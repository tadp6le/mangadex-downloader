# MangaDex → CBZ Downloader

A small Node.js (Express) web app for **mangadex.org**: paste any series URL, tick the chapters you want (or type a range), and download either a **zip with one `.cbz` per chapter** or **one big `.cbz`** with everything inside.

It uses **MangaDex's official public API** (`api.mangadex.org`) — no HTML scraping, no fragile markup. Runs comfortably on Render's free tier.

> **Personal use only.** Manga content belongs to its creators. Use this for offline reading, and be kind to MangaDex (the tool already rate-limits itself: sequential page downloads with a delay, retries with backoff).

---

## What it does

| Feature | Detail |
| --- | --- |
| Any URL | Accepts `mangadex.org/title/{uuid}/slug`, `.../title/{uuid}`, chapter URLs (`/chapter/{uuid}` → resolved to the series via API), bare UUIDs, and legacy numeric title IDs (mapped via the API when MangaDex still knows them). |
| Language | Series translated into several languages get a language dropdown (EN / PL / MS / ...); the list reloads for the chosen one. |
| Chapter list | Paginates the whole feed (500 per request), ascending, external (publisher-hosted) chapters excluded, page counts shown. |
| Selection | Checkboxes with select all/none, or type a range in the "Chapters" box: `23-67`, `23 and 67`, `23 to 67`, or mixes like `5, 12, 40-90` and `1-3 and 6`. Ranges are inclusive on both ends and match decimal chapters (23.5) too. `and`/`to` join a range only when both sides are bare numbers; next to an existing range they act as list separators. |
| Output | Two modes: **Zip with one .cbz per chapter** (1 chapter → a single `.cbz`; multiple → one zip with `Title - Ch N.cbz` inside) or **One big .cbz** — all chapters flattened with entries named `001_0001.jpg`, `001_0002.jpg`, `002_0001.jpg`, ... so comic readers keep the reading order across chapters. The big CBZ streams straight to disk (low memory even for huge jobs). |
| Image quality | **Low (data saver)** uses MangaDex's built-in compressed images — verified ~80% smaller (91KB vs 475KB on Norigam) with identical pixel dimensions. **Full quality** uses the original images. Low is the default; chapters without data-saver images automatically fall back to full. (MangaDex has no q70/q90 variants, so Low vs Full are the two real options.) |
| Progress | Polling-based progress ("Downloading Ch 12 — page 8/25, chapter 3/10"). |
| Safety limits | Max 100 chapters per job, max ~400MB per job, one job at a time, 30-minute file TTL — tunable via `MAX_CHAPTERS_PER_JOB` / `MAX_JOB_MB` env vars. |

## Run locally

```bash
npm install
npm start
# open http://localhost:3000
```

Requires Node.js 18+ (built-in `fetch`).

## Deploy on Render (free tier)

1. Push this folder to a GitHub repository.
2. Render: **New → Blueprint** (reads `render.yaml`) or **New → Web Service** manually:
   - Runtime: Node · Build: `npm install` · Start: `npm start` · Plan: Free
3. Done — `https://<service>.onrender.com`.

Free-tier notes: the instance sleeps after ~15 min idle (first visitor waits ~60s); storage is ephemeral, so finished files are kept for 30 minutes only — download them right away.

## Project layout

```
mangadex-cbz-scraper/
├── server.js          # Express app + API endpoints
├── lib/
│   ├── api.js         # MangaDex API client (URL parsing, manga, feed, at-home server)
│   ├── downloader.js  # Page downloads (data / data-saver, retries + delay)
│   ├── packer.js      # Per-chapter CBZ builder (archiver, low memory)
│   └── jobs.js        # Job queue, both output modes, progress, temp-file lifecycle
├── public/index.html  # Minimal web UI (single file, no framework)
├── render.yaml        # Render Blueprint config
└── package.json
```

## API

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/chapters?url=<mangadex url>&lang=en` | Chapter list + available languages |
| POST | `/api/download` `{mangaTitle, quality, mode, chapters:[{id, chapterNo, title}]}` | Start job → `{id}` (chapter UUIDs only; page URLs are resolved server-side) |
| GET | `/api/progress/:id` | Poll progress |
| GET | `/api/file/:id` | Download finished zip/cbz |
| DELETE | `/api/progress/:id` | Cancel a queued job |

## If MangaDex changes

All endpoints are the official documented API (`/manga/{uuid}`, `/manga/{uuid}/feed`, `/at-home/server/{id}`), so changes are rare. The only place to touch would be `lib/api.js`. Respect their rate limits (5 req/s API; images are throttled harder) — this tool already paces itself.
