'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { fetchSeries } = require('./lib/scraper');
const { createJob, getJob, abandonJob, listLibrary, deleteLibraryItem } = require('./lib/jobs');
const keepalive = require('./lib/keepalive');
const { serveFile } = require('./lib/rangeFile');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/** GET /api/ping -> used by the keep-alive pinger (and any uptime monitor). */
app.get('/api/ping', (req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

/** GET /api/chapters?url=<any mangadex.org/title url or uuid> -> chapter list */
app.get('/api/chapters', async (req, res) => {
  try {
    const raw = String(req.query.url || '');
    if (!raw.trim()) return res.status(400).json({ error: 'Paste a mangadex.org series URL first.' });
    const data = await fetchSeries(raw);
    res.json({
      uuid: data.uuid,
      title: data.title,
      altTitle: data.altTitle,
      status: data.status,
      coverUrl: data.coverUrl,
      languages: data.languages,
      totalRaw: data.totalRaw,
      byLanguage: data.byLanguage,
    });
  } catch (err) {
    console.error('[chapters]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** POST /api/download {url?, seriesTitle, episodes:[{id, chapter, title}], quality, mode} -> {id} */
app.post('/api/download', (req, res) => {
  try {
    const { seriesTitle, episodes, quality, mode } = req.body || {};
    if (!Array.isArray(episodes) || !episodes.length) {
      return res.status(400).json({ error: 'A non-empty episodes array is required.' });
    }
    if (quality && !['low', 'original'].includes(quality)) {
      return res.status(400).json({ error: 'quality must be "low" (data-saver) or "original".' });
    }
    if (mode && !['zip', 'single'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be zip or single.' });
    }
    const { id } = createJob({ seriesTitle, episodes, quality: quality || 'low', mode: mode || 'zip' });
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
    pageCurrent: job.pageCurrent || 0,
    pageTotal: job.pageTotal || 0,
    message: job.message,
    done: job.done,
    error: job.error,
    warning: job.warning || null,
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

/** GET /api/library -> all finished downloads (for re-downloading) */
app.get('/api/library', (req, res) => {
  res.json({ items: listLibrary(), keepalive: keepalive.status() });
});

/** DELETE /api/library/:id -> delete a finished download manually */
app.delete('/api/library/:id', async (req, res) => {
  const ok = await deleteLibraryItem(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Unknown library item.' });
  res.json({ ok: true });
});

/** GET /api/keepalive -> current stay-online state */
app.get('/api/keepalive', (req, res) => {
  res.json(keepalive.status());
});

/** POST /api/keepalive {enabled} -> toggle stay-online mode */
app.post('/api/keepalive', (req, res) => {
  const enabled = !!(req.body && req.body.enabled);
  keepalive.setKeepAlive(enabled, {
    onDisable: () => {
      // resume normal TTL: give every existing file a fresh 30-minute window
      require('./lib/jobs').resetExpiryClock();
    },
    onEnable: () => {
      // files that finished before the toggle was switched on are kept too
      require('./lib/jobs').clearExpiry();
    },
  });
  console.log(`[keepalive] ${enabled ? 'ON' : 'OFF'}`);
  res.json(keepalive.status());
});

app.listen(PORT, () => {
  console.log(`mangadex-cbz-scraper listening on port ${PORT}`);
});
