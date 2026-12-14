# MangaDex → CBZ downloader

A small Node/Express site that downloads chapters from **any** MangaDex series
and packs them into `.cbz` files. Deployable on Render's free tier.

Example series: https://mangadex.org/title/af96ad04-08d2-4aff-ba50-6794e06c8404/norigam

## Features

| Feature | How |
| --- | --- |
| Any series URL | Paste any `mangadex.org/title/<uuid>/...` URL (or a bare UUID). The UUID is detected automatically. |
| Chapter list | Official MangaDex JSON API (`api.mangadex.org`), paginated 500/page. Duplicate uploads of the same chapter (different scanlation groups) are collapsed to the most recent one. Chapters hosted off-site (externalUrl) are hidden. |
| Language picker | Languages available for the series appear in a dropdown (e.g. en / pl / ms); the list re-filters when you change it. |
| Range selection | Type ranges like `23 and 67` (both ends included), `101-160`, or mixed `5, 12, 40-42`. **Decimal chapters (110.5, 132.1, 132.2) inside a numeric range are selected too.** Ranges compare numerically, and single numbers that don't exist are skipped. |
| Chapter rows | Shown like the manga list: `#132 ch.132 - happy days`, with scanlation group and page count. |
| Quality | **Low** = MangaDex's `data-saver` images (typically ~85% smaller than originals, same page count). **Original** = full quality. If a data-saver page is missing, it falls back to the original for that page automatically. |
| Output mode | `zip with one .cbz per chapter` (default) or `one big .cbz with all chapters` (pages renamed `001_p0001.jpg`, `002_p0001.jpg`, … so reading order survives). |
| Progress | Serial job queue (one job at a time), live progress bar with per-page status, cancel button. |
| **Keep server online toggle** | While enabled the server self-pings its public URL every 10 minutes so a Render free instance doesn't sleep after 15 idle minutes, AND finished downloads are never auto-deleted. Turn it off and every existing file gets a fresh 30-minute window before deletion. On Render the toggle works via `RENDER_EXTERNAL_URL` (set automatically); locally it still controls file retention (no pings). |
| **Downloads library** | Every finished zip/cbz stays listed with its size. If your first download fails, click **Download again** — no re-scraping needed. Each item also has a manual Delete. |
| Size-limit safety | If a job passes the size limit (default 400MB), it **finalizes with the complete chapters it already finished** — no half chapters are ever packed and nothing already scraped is dropped. A warning tells you how many chapters made it in and to run a second batch for the rest. |
| Limits | `MAX_CHAPTERS_PER_JOB=100`, `MAX_JOB_MB=400` (env vars). |

## Run locally

```bash
npm install
npm start          # http://localhost:3000
```

## Deploy on Render

### Option A — Blueprint
1. Push this folder to a GitHub repo.
2. On Render: New → Blueprint → select the repo. `render.yaml` sets everything.

### Option B — Manual
1. New → Web Service → connect the repo.
2. Build `npm install`, Start `npm start`, runtime Node.
3. Add env vars `MAX_CHAPTERS_PER_JOB=100`, `MAX_JOB_MB=400`.

Notes on the free tier:
- Cold start is ~60s; the **Keep server online** toggle prevents the idle spin-down.
- Keeping it awake 24/7 uses your 750 free instance-hours per month (~31 days), i.e. one always-on service fits within the free allowance.
- Temp storage is wiped on restart/redeploy — that is the one case where library files disappear even with the toggle on.

## API

| Endpoint | Description |
| --- | --- |
| `GET /api/chapters?url=` | Series meta + deduped chapters per language (`byLanguage[lang]` arrays). |
| `POST /api/download` | Body `{seriesTitle, quality: 'low'|'original', mode: 'zip'|'single', episodes:[{id, chapter, title, group}]}` → `{id}`. |
| `GET /api/progress/:id` | Job status; includes `warning` for partial (size-limited) results. |
| `DELETE /api/progress/:id` | Cancel a queued job. |
| `GET /api/file/:id` | Download (or re-download) the finished file. |
| `GET /api/library` | All finished downloads + keepalive status. |
| `DELETE /api/library/:id` | Manually delete one finished download. |
| `GET /api/keepalive` / `POST /api/keepalive {enabled}` | Read / toggle stay-online mode. |
| `GET /api/ping` | Health check (also hit by the self-pinger). |

## If MangaDex changes its API

Only `lib/scraper.js` (feed/meta endpoints), `lib/downloader.js` (`/at-home/server/{id}`, `/data/{hash}/...` and `/data-saver/{hash}/...` URL shapes) should need edits. `lib/jobs.js` and `lib/packer.js` are site-independent.
