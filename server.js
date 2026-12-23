'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { toListUrl, fetchChapters } = require('./lib/scraper');
const { createJob, getJob, abandonJob } = require('./lib/jobs');
const { serveFile } = require('./lib/rangeFile');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/** GET /api/chapters?url=<any webtoon url> -> chapter list */
app.get('/api/chapters', async (req, res) => {
  try {
    const raw = String(req.query.url || '');
    if (!raw.trim()) return res.status(400).json({ error: 'Paste a webtoons.com URL first.' });
    const listUrl = await toListUrl(raw);
    const data = await fetchChapters(listUrl, { maxPages: Number(process.env.MAX_LIST_PAGES || 150) });
    res.json({
      title: data.title,
      count: data.count,
      listUrl: data.listUrl,
      episodes: data.episodes.map((e) => ({ no: e.no, index: e.index, title: e.title, date: e.date, href: e.href })),
    });
  } catch (err) {
    console.error('[chapters]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** POST /api/download {url, seriesTitle, episodes:[{no,title,href}]} -> {id} */
app.post('/api/download', (req, res) => {
  try {
    const { url, seriesTitle, episodes, quality, mode } = req.body || {};
    if (!url || !Array.isArray(episodes) || !episodes.length) {
      return res.status(400).json({ error: 'url and a non-empty episodes array are required.' });
    }
    if (quality && !['low', 'medium', 'high', 'original'].includes(quality)) {
      return res.status(400).json({ error: 'quality must be low, medium, high or original.' });
    }
    if (mode && !['zip', 'single'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be zip or single.' });
    }
    for (const ep of episodes) {
      if (!ep || typeof ep.href !== 'string' || !/^https?:\/\/([a-z0-9]+\.)?webtoons\.com\//i.test(ep.href)) {
        return res.status(400).json({ error: 'Invalid episode href detected.' });
      }
    }
    const { id } = createJob({ url, seriesTitle, episodes, quality: quality || 'low', mode: mode || 'zip' });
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

/** GET/HEAD /api/file/:id -> the finished zip/cbz (download or re-download).
 *  Supports HTTP Range requests (206 Partial Content), so interrupted
 *  downloads resume from where they stopped instead of restarting.
 *  HEAD returns the same headers with no body. */
function handleFileRequest(req, res) {
  const job = getJob(req.params.id);
  if (!job || !job.done || job.stage !== 'done' || !job.filePath) {
    return res.status(404).json({ error: 'File not ready.' });
  }
  if (!fs.existsSync(job.filePath)) {
    return res.status(410).json({ error: 'File no longer on the server (temp storage was cleared). Scrape again.' });
  }
  serveFile(req, res, { filePath: job.filePath, filename: job.filename, mime: job.mime });
}
app.get('/api/file/:id', handleFileRequest);
app.head('/api/file/:id', handleFileRequest);

app.listen(PORT, () => {
  console.log(`webtoon-cbz-scraper listening on port ${PORT}`);
});
