'use strict';

const express = require('express');
const path = require('path');
const { toMangaUuid, getManga, getChapters } = require('./lib/api');
const { createJob, getJob, abandonJob } = require('./lib/jobs');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/** GET /api/chapters?url=<any mangadex url>&lang=en -> chapter list */
app.get('/api/chapters', async (req, res) => {
  try {
    const raw = String(req.query.url || '');
    if (!raw.trim()) return res.status(400).json({ error: 'Paste a mangadex.org URL first.' });
    const lang = String(req.query.lang || '').trim() || undefined;
    const uuid = await toMangaUuid(raw);
    const manga = await getManga(uuid);
    const requestedLang = lang && manga.languages.includes(lang) ? lang : manga.languages[0];
    const chapters = await getChapters(uuid, requestedLang, {
      maxChapters: Number(process.env.MAX_CHAPTERS || 2000),
    });
    if (!chapters.length) {
      return res.status(404).json({
        error: `No chapters available in "${requestedLang}". Try one of the other languages this series has been translated into.`,
        languages: manga.languages,
      });
    }
    res.json({
      uuid: manga.uuid,
      title: manga.title,
      coverUrl: manga.coverUrl,
      languages: manga.languages,
      language: requestedLang,
      count: chapters.length,
      chapters: chapters.map((c) => ({
        id: c.id,
        no: c.no,
        displayNo: c.displayNo,
        chapterNo: c.chapterNo,
        title: c.title,
        volume: c.volume,
        pages: c.pages,
      })),
    });
  } catch (err) {
    console.error('[chapters]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** POST /api/download {mangaTitle, quality, mode, chapters:[{id, chapterNo, title}]} -> {id} */
app.post('/api/download', (req, res) => {
  try {
    const { mangaTitle, quality, mode, chapters } = req.body || {};
    if (quality && !['low', 'medium', 'high', 'original'].includes(quality)) {
      return res.status(400).json({ error: 'quality must be low, medium, high or original.' });
    }
    if (mode && !['zip', 'single'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be zip or single.' });
    }
    const { id } = createJob({ mangaTitle, quality, mode, chapters });
    res.json({ id });
  } catch (err) {
    console.error('[download]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** GET /api/progress/:id -> job status (poll this) */
app.get('/api/progress/:id', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Unknown job id.' });
  res.json({
    id: job.id,
    stage: job.stage,
    current: job.current,
    total: job.total,
    message: job.message,
    done: job.done,
    error: job.error,
    ready: job.done && job.stage === 'done',
    filename: job.filename,
    bytes: job.bytes,
  });
});

/** DELETE /api/progress/:id -> allow the client to cancel a queued job */
app.delete('/api/progress/:id', (req, res) => {
  abandonJob(req.params.id);
  res.json({ ok: true });
});

/** GET /api/file/:id -> the finished zip/cbz */
app.get('/api/file/:id', (req, res) => {
  const job = getJob(req.params.id);
  if (!job || !job.done || job.stage !== 'done' || !job.filePath) {
    return res.status(404).json({ error: 'File not ready.' });
  }
  res.setHeader('Content-Type', job.mime);
  res.setHeader('Content-Length', job.bytes);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(job.filename)}`);
  const fs = require('fs');
  fs.createReadStream(job.filePath)
    .on('error', () => res.status(500).end())
    .pipe(res);
});

app.listen(PORT, () => {
  console.log(`mangadex-cbz-scraper listening on port ${PORT}`);
});
