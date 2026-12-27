'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
const ROOT = __dirname;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive'
};

// Public static files allowlist (never serve server code, config dotfiles, or git history)
const ALLOWED_FILES = new Set([
  '/index.html',
  '/styles.css',
  '/nelson-embed.css',
  '/data.js',
  '/nelson-data.js',
  '/firebase-config.js',
  '/firebase-applet-config.json',
  '/nelson-embed.js',
  '/app.js',
  '/cloud-sync.js',
  '/sw.js',
  '/version.json',
  '/manifest.webmanifest',
  '/pediatrics-qbank-offline.html',
  '/pediatrics-major2-qbank.apk',
  '/icons/icon.svg'
]);

const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.webmanifest', '.svg', '.txt']);

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let pathname = '/';
  try {
    pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch (_) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  if (pathname === '/' || pathname === '') pathname = '/index.html';
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }

  if (!ALLOWED_FILES.has(pathname)) {
    // Fallback only for navigation routes, not missing assets
    if (path.extname(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    pathname = '/index.html';
  }

  const filePath = path.join(ROOT, pathname);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Vary': 'Accept-Encoding'
    };

    if (pathname === '/sw.js' || pathname === '/index.html' || pathname === '/version.json') {
      headers['Cache-Control'] = 'no-cache';
    } else if (pathname === '/pediatrics-qbank-offline.html') {
      headers['Content-Disposition'] = 'inline; filename="pediatrics-qbank-offline.html"';
      headers['Cache-Control'] = 'public, max-age=300';
    } else if (pathname === '/pediatrics-major2-qbank.apk') {
      headers['Content-Disposition'] = 'attachment; filename="pediatrics-major2-qbank.apk"';
      headers['Cache-Control'] = 'public, max-age=300';
    } else {
      headers['Cache-Control'] = 'public, max-age=3600';
    }

    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (COMPRESSIBLE.has(ext) && acceptEnc.includes('gzip') && data.length > 1024) {
      zlib.gzip(data, { level: 6 }, (gzErr, gzData) => {
        if (gzErr) {
          headers['Content-Length'] = data.length;
          res.writeHead(200, headers);
          res.end(req.method === 'HEAD' ? undefined : data);
          return;
        }
        headers['Content-Encoding'] = 'gzip';
        headers['Content-Length'] = gzData.length;
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : gzData);
      });
      return;
    }

    headers['Content-Length'] = data.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Pediatrics QBank listening on http://localhost:${PORT}`);
});
