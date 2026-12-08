'use strict';

/**
 * Job manager (MangaDex): one download job at a time, progress polling via
 * GET /api/progress/:id, finished file served from a temp dir that self-cleans.
 * The client only ever sends chapter UUIDs; page URLs are re-resolved
 * server-side from the official at-home API on every chapter.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const archiver = require('archiver');

const { getChapterPages } = require('./api');
const { downloadChapterImages } = require('./downloader');
const { buildChapterCbz, safeName } = require('./packer');

const TMP_DIR = path.join(os.tmpdir(), 'mangadex-cbz-jobs');
const JOB_TTL_MS = 30 * 60 * 1000; // finished files are removed after 30 min

const MAX_CHAPTERS_PER_JOB = Number(process.env.MAX_CHAPTERS_PER_JOB || 100);
const MAX_JOB_MB = Number(process.env.MAX_JOB_MB || 400);

if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

const jobs = new Map();
let queue = Promise.resolve(); // serializes jobs

/** Remove stale jobs/files (called on an interval). */
function cleanup() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.done && now - job.finishedAt > JOB_TTL_MS) {
      if (job.filePath) fs.promises.unlink(job.filePath).catch(() => {});
      jobs.delete(id);
    }
  }
}
setInterval(cleanup, 5 * 60 * 1000).unref();

/**
 * Create and queue a download job.
 * @param {{mangaTitle:string, quality:string, mode:string, chapters:Array<{id:string, chapterNo:number|null, title:string}>}} input
 * @returns {{id:string}}
 */
function createJob({ mangaTitle, quality, mode, chapters }) {
  if (!chapters || !chapters.length) throw new Error('No chapters selected.');
  if (chapters.length > MAX_CHAPTERS_PER_JOB) {
    throw new Error(`Too many chapters selected (${chapters.length}). Limit is ${MAX_CHAPTERS_PER_JOB} per job.`);
  }
  for (const c of chapters) {
    if (!c || typeof c.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(c.id)) {
      throw new Error('Invalid chapter id detected.');
    }
  }
  const id = crypto.randomUUID();
  const job = {
    id,
    done: false,
    started: false,
    error: null,
    stage: 'queued',
    current: 0,
    total: chapters.length,
    message: 'Waiting in queue…',
    filePath: null,
    filename: null,
    mime: 'application/zip',
    createdAt: Date.now(),
    finishedAt: null,
    bytes: 0,
  };
  jobs.set(id, job);
  queue = queue.then(() => runJob(job, { mangaTitle, quality, mode, chapters })).catch(() => {});
  return { id };
}

function setProgress(job, stage, current, total, message) {
  job.stage = stage;
  job.current = current;
  job.total = total;
  if (message) job.message = message;
}

function chapterLabel(c) {
  return c.chapterNo !== null && c.chapterNo !== undefined ? `Ch ${c.chapterNo}` : `#${c.no || '?'}`;
}

/**
 * Run one job. Output modes:
 *  - 'zip'    (default): one .cbz per chapter, packed into a single .zip
 *  - 'single': ALL chapters' images flattened into one big .cbz, entries named
 *              "<chapter position>_<page>.jpg" so readers keep page order.
 *              The big cbz streams straight to disk, so RAM stays low even
 *              for huge experiment files.
 */
async function runJob(job, { mangaTitle, quality = 'low', mode = 'zip', chapters }) {
  if (job.done) return; // abandoned before it started
  job.started = true;
  const title = safeName(mangaTitle || 'mangadex');
  try {
    setProgress(job, 'preparing', 0, chapters.length, 'Preparing…');

    const oneBigCbz = mode === 'single' && chapters.length > 1;
    const multiple = chapters.length > 1;
    const outName = oneBigCbz
      ? `${title} - ${chapters.length} chapters.cbz`
      : multiple
        ? `${title} - ${chapters.length} chapters.zip`
        : `${title} - ${chapterLabel(chapters[0])}.cbz`;
    const outPath = path.join(TMP_DIR, `${job.id}.tmp`);
    job.mime = multiple && !oneBigCbz ? 'application/zip' : 'application/vnd.comicbook+zip';

    let master = null;
    let out = null;
    let written = 0;

    if (multiple) {
      out = fs.createWriteStream(outPath);
      master = archiver('zip', { store: true });
      master.on('warning', () => {});
      master.pipe(out);
    }

    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      if (job.abandoned) break;
      setProgress(job, 'downloading', i, chapters.length, `Downloading ${chapterLabel(ch)}…`);

      const pages = await getChapterPages(ch.id);
      const images = await downloadChapterImages(pages, {
        quality,
        onImage: (imgIdx, imgTotal) => {
          job.message = `Downloading ${chapterLabel(ch)} — page ${imgIdx}/${imgTotal} (chapter ${i + 1}/${chapters.length})`;
        },
      });

      setProgress(job, 'packing', i, chapters.length, `Packing ${chapterLabel(ch)}…`);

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
          const sub = ch.title ? ` - ${safeName(ch.title)}` : '';
          const entry = `${title} - ${chapterLabel(ch)}${sub}.cbz`;
          master.append(cbzBuffer, { name: entry });
        } else {
          fs.writeFileSync(outPath, cbzBuffer);
        }
      }
      if (written > MAX_JOB_MB * 1024 * 1024) {
        throw new Error(`Job exceeded the ${MAX_JOB_MB}MB size limit. Try fewer chapters at once.`);
      }
      job.bytes = written;
    }

    if (multiple) {
      setProgress(job, 'finalizing', chapters.length, chapters.length, 'Finalizing archive…');
      await master.finalize();
      await new Promise((resolve, reject) => {
        out.on('finish', resolve);
        out.on('error', reject);
      });
    }

    job.filePath = outPath;
    job.filename = outName;
    job.stage = 'done';
    job.message = 'Ready. Your download should start automatically.';
    job.done = true;
    job.finishedAt = Date.now();
    job.bytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : written;
  } catch (err) {
    job.done = true;
    job.finishedAt = Date.now();
    job.stage = 'error';
    job.error = err.message || String(err);
    job.message = job.error;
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

module.exports = { createJob, getJob, abandonJob, TMP_DIR };
