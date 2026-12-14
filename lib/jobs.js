'use strict';

/**
 * Job manager. One download job at a time (protects the 512MB free tier),
 * progress via GET /api/progress/:id, and a persistent "library" of finished
 * downloads that can be re-downloaded.
 *
 * File retention rules:
 *  - keepalive OFF: finished files are deleted 30 minutes after completion.
 *  - keepalive ON : nothing is auto-deleted; files stay until the toggle is
 *    turned off, the server restarts, or you delete them from the library.
 *    When the toggle is switched off, the 30-minute countdown restarts for
 *    every existing file, so nothing vanishes instantly.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const archiver = require('archiver');

const { downloadChapterImages } = require('./downloader');
const { buildChapterCbz, safeName } = require('./packer');
const keepalive = require('./keepalive');

const TMP_DIR = path.join(os.tmpdir(), 'mangadex-cbz-jobs');
const JOB_TTL_MS = 30 * 60 * 1000; // finished files are removed 30 min after they become deletable

const MAX_CHAPTERS_PER_JOB = Number(process.env.MAX_CHAPTERS_PER_JOB || 100);
const MAX_JOB_MB = Number(process.env.MAX_JOB_MB || 400);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

const jobs = new Map();
let queue = Promise.resolve(); // serializes jobs

function now() {
  return Date.now();
}

/** Remove stale jobs/files. Skipped entirely while the keep-online toggle is on. */
function cleanup() {
  if (keepalive.isEnabled()) return; // toggle on: keep everything
  const t = now();
  for (const [id, job] of jobs) {
    if (job.done && job.deletableAfter && t > job.deletableAfter) {
      if (job.filePath) fs.promises.unlink(job.filePath).catch(() => {});
      jobs.delete(id);
    }
  }
}
setInterval(cleanup, 60 * 1000).unref();

/** Called when the keep-online toggle is turned OFF: restart the TTL clock
 *  for every finished file so users get a fresh 30-minute grace period. */
function resetExpiryClock() {
  const t = now();
  for (const job of jobs.values()) {
    if (job.done && job.stage === 'done') job.deletableAfter = t + JOB_TTL_MS;
  }
}

/** Called when the keep-online toggle is turned ON: every existing finished
 *  file stops being deletable until the toggle goes off again. */
function clearExpiry() {
  for (const job of jobs.values()) {
    if (job.done && job.stage === 'done') job.deletableAfter = null;
  }
}

function chapterLabel(ep) {
  if (ep.chapter != null && String(ep.chapter).trim() !== '') return `Ch ${ep.chapter}`;
  return 'Oneshot';
}

/**
 * Create and queue a download job.
 * @param {object} input {seriesTitle, episodes:[{id, chapter, num, title, group}], quality, mode}
 * @returns {{id:string}}
 */
function createJob({ seriesTitle, episodes, quality, mode }) {
  if (!Array.isArray(episodes) || !episodes.length) {
    const err = new Error('No chapters selected.');
    err.status = 400;
    throw err;
  }
  if (episodes.length > MAX_CHAPTERS_PER_JOB) {
    const err = new Error(`Too many chapters selected (${episodes.length}). Limit is ${MAX_CHAPTERS_PER_JOB} per job.`);
    err.status = 400;
    throw err;
  }
  for (const ep of episodes) {
    if (!ep || typeof ep.id !== 'string' || !UUID_RE.test(ep.id)) {
      const err = new Error('Invalid chapter id detected.');
      err.status = 400;
      throw err;
    }
  }
  const id = crypto.randomUUID();
  const job = {
    id,
    done: false,
    started: false,
    abandoned: false,
    error: null,
    stage: 'queued',
    current: 0,
    total: episodes.length,
    pageCurrent: 0,
    pageTotal: 0,
    message: 'Waiting in queue…',
    filePath: null,
    filename: null,
    mime: 'application/zip',
    createdAt: now(),
    finishedAt: null,
    deletableAfter: null, // null while keepalive is on
    seriesTitle: seriesTitle || 'MangaDex series',
    chapterCount: episodes.length,
    bytes: 0,
  };
  jobs.set(id, job);
  queue = queue.then(() => runJob(job, { seriesTitle, episodes, quality, mode })).catch(() => {});
  return { id };
}

function setProgress(job, stage, current, total, message) {
  job.stage = stage;
  job.current = current;
  job.total = total;
  if (message) job.message = message;
}

/**
 * Run one job. Output modes:
 *  - 'zip'    (default): one .cbz per chapter, packed into a single .zip
 *  - 'single': ALL chapters' images flattened into one big .cbz, entries named
 *              "<chapter position>_p<page>.ext" so readers keep page order.
 *              The big cbz streams straight to disk, so RAM stays low.
 */
async function runJob(job, { seriesTitle, episodes, quality = 'low', mode = 'zip' }) {
  if (job.done || job.abandoned) return; // abandoned before it started
  job.started = true;
  const title = safeName(seriesTitle || 'mangadex');
  try {
    setProgress(job, 'preparing', 0, episodes.length, 'Preparing…');

    const oneBigCbz = mode === 'single' && episodes.length > 1;
    const multiple = episodes.length > 1;
    const outPath = path.join(TMP_DIR, `${job.id}.tmp`);
    job.mime = multiple && !oneBigCbz ? 'application/zip' : 'application/vnd.comicbook+zip';

    let master = null;
    let out = null;
    let written = 0;
    let delivered = 0;        // chapters fully inside the archive (never half chapters)
    let limitReached = false; // stopped early because of the size limit
    const sizeLimit = MAX_JOB_MB * 1024 * 1024;

    if (multiple) {
      out = fs.createWriteStream(outPath);
      master = archiver('zip', { store: true });
      master.on('warning', () => {});
      master.pipe(out);
    }

    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      if (job.abandoned) break;
      setProgress(job, 'downloading', i, episodes.length, `Downloading chapter ${ep.chapter ?? 'oneshot'}…`);

      const images = await downloadChapterImages(ep.id, {
        quality,
        onImage: (imgIdx, imgTotal) => {
          job.pageCurrent = imgIdx;
          job.pageTotal = imgTotal;
          job.message = `Downloading chapter ${ep.chapter ?? 'oneshot'}${ep.title ? ' - ' + ep.title : ''} — page ${imgIdx}/${imgTotal} (chapter ${i + 1}/${episodes.length})`;
        },
      });
      job.pageCurrent = 0;
      job.pageTotal = 0;

      setProgress(job, 'packing', i, episodes.length, `Packing chapter ${ep.chapter ?? 'oneshot'}…`);

      if (oneBigCbz) {
        // Flatten: chapter position prefix keeps every page in reading order.
        const prefix = String(i + 1).padStart(3, '0');
        for (const img of images) {
          written += img.buffer.length;
          master.append(img.buffer, { name: `${prefix}_${img.name}` });
        }
      } else {
        const cbzBuffer = await buildChapterCbz(images);
        written += cbzBuffer.length;
        if (multiple) {
          const entry = `${title} - ${chapterLabel(ep)}.cbz`;
          master.append(cbzBuffer, { name: entry });
        } else {
          fs.writeFileSync(outPath, cbzBuffer);
        }
      }
      // The chapter is now 100% inside the archive. Only now do we check the
      // size limit, so a limit hit never throws away finished chapters and
      // never leaves a half-downloaded chapter in the file.
      delivered = i + 1;
      if (written > sizeLimit && delivered < episodes.length) {
        limitReached = true;
        setProgress(
          job,
          'packing',
          delivered,
          episodes.length,
          `Size limit (${MAX_JOB_MB}MB) reached after ${delivered} complete chapters — finalizing with what's done…`
        );
        break;
      }
      job.bytes = written;
    }

    // Output filename reflects how many chapters actually made it in.
    const deliveredEps = episodes.slice(0, delivered);
    const firstLabel = deliveredEps[0].chapter != null ? deliveredEps[0].chapter : 'oneshot';
    const lastLabel = deliveredEps[deliveredEps.length - 1].chapter != null ? deliveredEps[deliveredEps.length - 1].chapter : 'oneshot';
    const outName = oneBigCbz
      ? `${title} - Ch ${firstLabel}-${lastLabel} (${deliveredEps.length} chapters).cbz`
      : multiple
        ? `${title} - ${deliveredEps.length} chapters.zip`
        : `${title} - ${chapterLabel(deliveredEps[0])}.cbz`;

    if (job.abandoned) {
      if (master) master.abort();
      try { fs.existsSync(outPath) && fs.unlinkSync(outPath); } catch {}
      return;
    }

    if (multiple) {
      setProgress(job, 'finalizing', episodes.length, episodes.length, 'Finalizing archive…');
      await master.finalize();
      await new Promise((resolve, reject) => {
        out.on('finish', resolve);
        out.on('error', reject);
      });
    }

    job.filePath = outPath;
    job.filename = outName;
    job.stage = 'done';
    job.done = true;
    if (limitReached) {
      const remaining = episodes.length - delivered;
      job.warning =
        `Stopped at the ${MAX_JOB_MB}MB size limit after ${delivered} complete chapters. ` +
        `${remaining} chapter(s) were NOT included — select them and run a second download. No half chapters were packed.`;
      job.message = `Ready (partial): ${delivered}/${episodes.length} complete chapters due to the size limit.`;
    } else {
      job.warning = null;
      job.message = 'Ready. Your download should start automatically.';
    }
    job.finishedAt = now();
    // With keepalive off, the 30-min TTL starts now; with it on, deletableAfter
    // stays null and cleanup() skips this job entirely.
    job.deletableAfter = keepalive.isEnabled() ? null : now() + JOB_TTL_MS;
    job.bytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : written;
  } catch (err) {
    job.done = true;
    job.finishedAt = now();
    job.stage = 'error';
    job.error = err.message || String(err);
    job.message = job.error;
    job.deletableAfter = now() + JOB_TTL_MS;
  }
}

function getJob(id) {
  return jobs.get(id) || null;
}

/** Mark a job abandoned (client gave up) so a queued job can skip itself. */
function abandonJob(id) {
  const job = jobs.get(id);
  if (job && !job.started) job.abandoned = true;
}

/** Library view: every finished (successful) job, oldest first. */
function listLibrary() {
  const items = [];
  for (const job of jobs.values()) {
    if (!job.done || job.stage !== 'done') continue;
    items.push({
      id: job.id,
      filename: job.filename,
      bytes: job.bytes,
      seriesTitle: job.seriesTitle,
      chapterCount: job.chapterCount,
      finishedAt: job.finishedAt,
      warning: job.warning || null,
      available: !!(job.filePath && fs.existsSync(job.filePath)),
      deletableAfter: job.deletableAfter,
      keptForever: keepalive.isEnabled() && job.deletableAfter === null,
    });
  }
  items.sort((a, b) => a.finishedAt - b.finishedAt);
  return items;
}

/** Delete one library item (file + job entry). */
async function deleteLibraryItem(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.filePath && fs.existsSync(job.filePath)) {
    await fs.promises.unlink(job.filePath).catch(() => {});
  }
  jobs.delete(id);
  return true;
}

module.exports = {
  createJob,
  getJob,
  abandonJob,
  listLibrary,
  deleteLibraryItem,
  resetExpiryClock,
  clearExpiry,
  cleanup,
  TMP_DIR,
};
| job.abandoned) return; // abandoned before it started
  job.started = true;
  const title = safeName(seriesTitle || 'mangadex');
  try {
    setProgress(job, 'preparing', 0, episodes.length, 'Preparing…');

    const oneBigCbz = mode === 'single' && episodes.length > 1;
    const multiple = episodes.length > 1;
    const outPath = path.join(TMP_DIR, `${job.id}.tmp`);
    job.mime = multiple && !oneBigCbz ? 'application/zip' : 'application/vnd.comicbook+zip';

    let master = null;
    let out = null;
    let written = 0;
    let delivered = 0;        // chapters fully inside the archive (never half chapters)
    let limitReached = false; // stopped early because of the size limit
    const sizeLimit = MAX_JOB_MB * 1024 * 1024;

    if (multiple) {
      out = fs.createWriteStream(outPath);
      master = archiver('zip', { store: true });
      master.on('warning', () => {});
      master.pipe(out);
    }

    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      if (job.abandoned) break;
      setProgress(job, 'downloading', i, episodes.length, `Downloading chapter ${ep.chapter ?? 'oneshot'}…`);

      const images = await downloadChapterImages(ep.id, {
        quality,
        onImage: (imgIdx, imgTotal) => {
          job.message = `Downloading chapter ${ep.chapter ?? 'oneshot'} — page ${imgIdx}/${imgTotal} (chapter ${i + 1}/${episodes.length})`;
        },
      });

      setProgress(job, 'packing', i, episodes.length, `Packing chapter ${ep.chapter ?? 'oneshot'}…`);

      if (oneBigCbz) {
        // Flatten: chapter position prefix keeps every page in reading order.
        const prefix = String(i + 1).padStart(3, '0');
        for (const img of images) {
          written += img.buffer.length;
          master.append(img.buffer, { name: `${prefix}_${img.name}` });
        }
      } else {
        const cbzBuffer = await buildChapterCbz(images);
        written += cbzBuffer.length;
        if (multiple) {
          const entry = `${title} - ${chapterLabel(ep)}.cbz`;
          master.append(cbzBuffer, { name: entry });
        } else {
          fs.writeFileSync(outPath, cbzBuffer);
        }
      }
      // The chapter is now 100% inside the archive. Only now do we check the
      // size limit, so a limit hit never throws away finished chapters and
      // never leaves a half-downloaded chapter in the file.
      delivered = i + 1;
      if (written > sizeLimit && delivered < episodes.length) {
        limitReached = true;
        setProgress(
          job,
          'packing',
          delivered,
          episodes.length,
          `Size limit (${MAX_JOB_MB}MB) reached after ${delivered} complete chapters — finalizing with what's done…`
        );
        break;
      }
      job.bytes = written;
    }

    // Output filename reflects how many chapters actually made it in.
    const deliveredEps = episodes.slice(0, delivered);
    const firstLabel = deliveredEps[0].chapter != null ? deliveredEps[0].chapter : 'oneshot';
    const lastLabel = deliveredEps[deliveredEps.length - 1].chapter != null ? deliveredEps[deliveredEps.length - 1].chapter : 'oneshot';
    const outName = oneBigCbz
      ? `${title} - Ch ${firstLabel}-${lastLabel} (${deliveredEps.length} chapters).cbz`
      : multiple
        ? `${title} - ${deliveredEps.length} chapters.zip`
        : `${title} - ${chapterLabel(deliveredEps[0])}.cbz`;

    if (job.abandoned) {
      if (master) master.abort();
      try { fs.existsSync(outPath) && fs.unlinkSync(outPath); } catch {}
      return;
    }

    if (multiple) {
      setProgress(job, 'finalizing', episodes.length, episodes.length, 'Finalizing archive…');
      await master.finalize();
      await new Promise((resolve, reject) => {
        out.on('finish', resolve);
        out.on('error', reject);
      });
    }

    job.filePath = outPath;
    job.filename = outName;
    job.stage = 'done';
    job.done = true;
    if (limitReached) {
      const remaining = episodes.length - delivered;
      job.warning =
        `Stopped at the ${MAX_JOB_MB}MB size limit after ${delivered} complete chapters. ` +
        `${remaining} chapter(s) were NOT included — select them and run a second download. No half chapters were packed.`;
      job.message = `Ready (partial): ${delivered}/${episodes.length} complete chapters due to the size limit.`;
    } else {
      job.warning = null;
      job.message = 'Ready. Your download should start automatically.';
    }
    job.finishedAt = now();
    // With keepalive off, the 30-min TTL starts now; with it on, deletableAfter
    // stays null and cleanup() skips this job entirely.
    job.deletableAfter = keepalive.isEnabled() ? null : now() + JOB_TTL_MS;
    job.bytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : written;
  } catch (err) {
    job.done = true;
    job.finishedAt = now();
    job.stage = 'error';
    job.error = err.message || String(err);
    job.message = job.error;
    job.deletableAfter = now() + JOB_TTL_MS;
  }
}

function getJob(id) {
  return jobs.get(id) || null;
}

/** Mark a job abandoned (client gave up) so a queued job can skip itself. */
function abandonJob(id) {
  const job = jobs.get(id);
  if (job && !job.started) job.abandoned = true;
}

/** Library view: every finished (successful) job, oldest first. */
function listLibrary() {
  const items = [];
  for (const job of jobs.values()) {
    if (!job.done || job.stage !== 'done') continue;
    items.push({
      id: job.id,
      filename: job.filename,
      bytes: job.bytes,
      seriesTitle: job.seriesTitle,
      chapterCount: job.chapterCount,
      finishedAt: job.finishedAt,
      warning: job.warning || null,
      available: !!(job.filePath && fs.existsSync(job.filePath)),
      deletableAfter: job.deletableAfter,
      keptForever: keepalive.isEnabled() && job.deletableAfter === null,
    });
  }
  items.sort((a, b) => a.finishedAt - b.finishedAt);
  return items;
}

/** Delete one library item (file + job entry). */
async function deleteLibraryItem(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.filePath && fs.existsSync(job.filePath)) {
    await fs.promises.unlink(job.filePath).catch(() => {});
  }
  jobs.delete(id);
  return true;
}

module.exports = {
  createJob,
  getJob,
  abandonJob,
  listLibrary,
  deleteLibraryItem,
  resetExpiryClock,
  clearExpiry,
  cleanup,
  TMP_DIR,
};
