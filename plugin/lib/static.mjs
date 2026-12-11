import fs from 'node:fs';
import path from 'node:path';

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ico': 'image/x-icon',
};

export function resolveSafePath(rootDir, requestPath) {
  if (!rootDir) return { ok: false, status: 404, error: 'root-unavailable' };
  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return { ok: false, status: 400, error: 'bad-encoding' };
  }

  if (decoded.includes('\0') || decoded.includes('\\')) {
    return { ok: false, status: 403, error: 'forbidden-path' };
  }

  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, status: 403, error: 'path-traversal' };
  }

  const normalized = path.posix.normalize(decoded.startsWith('/') ? decoded : `/${decoded}`);

  let rootReal;
  try {
    rootReal = fs.realpathSync(rootDir);
  } catch {
    return { ok: false, status: 404, error: 'root-missing' };
  }

  const rel = normalized.replace(/^\/+/, '');
  if (!rel) {
    return { ok: false, status: 403, error: 'directory-not-allowed' };
  }

  const candidate = path.resolve(rootReal, rel);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
    return { ok: false, status: 403, error: 'path-traversal' };
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { ok: false, status: 404, error: 'not-found' };
    }
    return { ok: false, status: 403, error: 'forbidden' };
  }

  if (realTarget !== rootReal && !realTarget.startsWith(rootReal + path.sep)) {
    return { ok: false, status: 403, error: 'symlink-escape' };
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    return { ok: false, status: 404, error: 'not-a-file' };
  }

  return { ok: true, filePath: realTarget, stat };
}

export function sendFileResponse(req, res, filePath, stat, { transformHtml } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.setHeader('Content-Type', contentType);

  if (transformHtml && ext === '.html') {
    const html = transformHtml(fs.readFileSync(filePath, 'utf8'));
    const buf = Buffer.from(html, 'utf8');
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 200;
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf);
    return;
  }

  res.setHeader('Accept-Ranges', 'bytes');

  const rangeHeader = req.headers.range;
  if (rangeHeader && stat.size > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    if (!match || (match[1] === '' && match[2] === '')) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      res.end();
      return;
    }

    let start = match[1] === '' ? 0 : Number.parseInt(match[1], 10);
    let end = match[2] === '' ? stat.size - 1 : Number.parseInt(match[2], 10);
    if (match[1] === '' && match[2] !== '') {
      const suffixLen = Number.parseInt(match[2], 10);
      start = Math.max(0, stat.size - suffixLen);
      end = stat.size - 1;
    }

    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      res.end();
      return;
    }

    end = Math.min(end, stat.size - 1);
    const chunkSize = end - start + 1;
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', String(chunkSize));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
    stream.pipe(res);
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Length', String(stat.size));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
  stream.pipe(res);
}

export function createStaticHandler({
  playerDir,
  audioDir = null,
  exportDir = null,
  transformIndexHtml = null,
  isAllowedMediaFile = null,
  isAllowedExportFile = null,
}) {
  return function handleStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return false;
    }

    let rootDir = playerDir;
    let relPath = pathname;
    let isIndex = false;
    let isMedia = false;
    let isExport = false;

    if (pathname === '/' || pathname === '/index.html') {
      relPath = '/index.html';
      isIndex = true;
    } else if (pathname.startsWith('/media/')) {
      rootDir = audioDir;
      relPath = pathname.slice('/media'.length);
      isMedia = true;
    } else if (pathname.startsWith('/export/')) {
      rootDir = exportDir;
      relPath = pathname.slice('/export'.length);
      isExport = true;
    }

    const resolved = resolveSafePath(rootDir, relPath);
    if (!resolved.ok) {
      res.statusCode = resolved.status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: resolved.error }));
      return true;
    }

    if (isMedia && typeof isAllowedMediaFile === 'function') {
      const baseName = path.basename(resolved.filePath);
      if (!isAllowedMediaFile(baseName, resolved.filePath)) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: 'media-not-referenced' }));
        return true;
      }
    }

    if (isExport && typeof isAllowedExportFile === 'function') {
      const baseName = path.basename(resolved.filePath);
      const cleanRel = relPath.replace(/^\/+/, '');
      if (cleanRel !== baseName || !isAllowedExportFile(baseName, resolved.filePath)) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: 'export-not-referenced' }));
        return true;
      }
    }

    sendFileResponse(req, res, resolved.filePath, resolved.stat, {
      transformHtml: isIndex ? transformIndexHtml : null,
    });
    return true;
  };
}
