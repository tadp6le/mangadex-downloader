'use strict';

/**
 * HTTP Range support for file download routes, so interrupted downloads can
 * resume instead of restarting from byte 0.
 *
 * Behaviour (per the requirements):
 *  - Every download response carries `Accept-Ranges: bytes`, `ETag`,
 *    `Last-Modified` and a `Content-Disposition: attachment` header.
 *  - `Range: bytes=start-end` / `bytes=start-` (and the suffix form
 *    `bytes=-N`, last N bytes) -> 206 Partial Content with
 *    `Content-Range: bytes start-end/total` and only those bytes, streamed
 *    from disk (never buffered whole in memory).
 *  - Multi-range (`bytes=0-1,5-6`) -> Range ignored, full file with 200.
 *  - Invalid / out-of-bounds range -> 416 with "Content-Range: bytes STAR/total"
 *    (STAR is the literal `*` character).
 *  - `If-Range` that does not match the current ETag (or Last-Modified date)
 *    -> Range ignored, full file with 200.
 *  - HEAD gets the same headers and no body.
 *
 * Note on Content-Length: for a 200/HEAD response it is the full file size;
 * for a 206 it is the size of the requested slice (that is what HTTP
 * requires and what browsers use to resume), while Content-Range carries
 * the total.
 */

const fs = require('fs');

/**
 * Parse a Range header for a resource of `total` bytes.
 * @param {string} header raw Range header value (e.g. "bytes=1000-1999")
 * @param {number} total total size in bytes (> 0)
 * @returns {{kind:'range', start:number, end:number}|{kind:'full'}|{kind:'unsatisfiable'}}
 *          end is inclusive
 */
function parseRangeHeader(header, total) {
  if (typeof header !== 'string') return { kind: 'full' };
  const value = header.trim();
  if (!value) return { kind: 'full' };

  // Only the "bytes" unit is supported. Other units -> ignore the header.
  const m = /^bytes\s*=\s*(.*)$/i.exec(value);
  if (!m) return { kind: 'full' };

  // Multi-range: ignore and serve the full file.
  const specs = m[1].split(',');
  if (specs.length > 1) return { kind: 'full' };

  const spec = specs[0].trim();
  const rm = /^(\d*)\s*-\s*(\d*)$/.exec(spec);
  if (!rm) return { kind: 'unsatisfiable' }; // malformed -> 416

  const [, rawStart, rawEnd] = rm;
  const hasStart = rawStart !== '';
  const hasEnd = rawEnd !== '';

  // "bytes=-" (neither side present) is malformed.
  if (!hasStart && !hasEnd) return { kind: 'unsatisfiable' };

  // Suffix form "bytes=-N": the last N bytes.
  if (!hasStart) {
    const n = parseInt(rawEnd, 10);
    if (n <= 0 || total === 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, total - n);
    return { kind: 'range', start, end: total - 1 };
  }

  const start = parseInt(rawStart, 10);
  if (start >= total) return { kind: 'unsatisfiable' }; // out of bounds

  let end = hasEnd ? parseInt(rawEnd, 10) : total - 1;
  if (end >= total) end = total - 1; // clamp, spec allows a too-large end
  if (start > end) return { kind: 'unsatisfiable' };

  return { kind: 'range', start, end };
}

/** Does the If-Range value match this file (ETag or HTTP-date)? */
function ifRangeMatches(ifRange, etag, mtime) {
  const value = String(ifRange).trim();
  if (!value) return false;
  if (value.startsWith('"') || value.startsWith('W/')) {
    return value === etag || value === `W/${etag}`;
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) return false;
  // Last-Modified dates have 1-second precision.
  return Math.floor(mtime.getTime() / 1000) * 1000 === t;
}

/**
 * Serve a file from disk with full Range / resume support.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{filePath:string, filename:string, mime:string}} file
 */
function serveFile(req, res, { filePath, filename, mime }) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return res.status(500).json({ error: 'File could not be read.' });
  }

  const total = stat.size;
  const etag = `"${total.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Content-Type', mime || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename*=UTF-8''${encodeURIComponent(filename || 'download')}`
  );

  // HEAD: same headers, no body, and Range is never applied.
  const isHead = req.method === 'HEAD';
  if (isHead) {
    res.setHeader('Content-Length', total);
    return res.end();
  }

  // If-Range that does not match the current file -> ignore the Range.
  const rangeHeader = req.headers.range;
  const useRange =
    rangeHeader && (!('if-range' in req.headers) || ifRangeMatches(req.headers['if-range'], etag, stat.mtime));

  const parsed = useRange ? parseRangeHeader(rangeHeader, total) : { kind: 'full' };

  if (parsed.kind === 'unsatisfiable') {
    res.status(416);
    res.setHeader('Content-Range', `bytes */${total}`);
    res.setHeader('Content-Length', 0);
    return res.end();
  }

  if (parsed.kind === 'range') {
    const { start, end } = parsed;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', end - start + 1);
    fs.createReadStream(filePath, { start, end })
      .on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      })
      .pipe(res);
    return;
  }

  // Full file (no Range, multi-range, or stale If-Range).
  res.status(200);
  res.setHeader('Content-Length', total);
  fs.createReadStream(filePath)
    .on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    })
    .pipe(res);
}

module.exports = { parseRangeHeader, serveFile };
