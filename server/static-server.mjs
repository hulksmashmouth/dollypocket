#!/usr/bin/env node
// Serves the static web build (from `npx expo export --platform web`) so the
// Pi's kiosk browser can load Dolly Pocket from localhost instead of a dev server.
// Single-page app with no router, so any unmatched path falls back to
// index.html rather than 404ing.
//
// It also forwards /ollama, /knowledge and /tts to the servers running beside
// it on this machine, so the app only ever talks to the address it was loaded
// from. That's what lets the same build work on the kiosk, from another device
// on the Wi-Fi, and from a phone over Tailscale's HTTPS address (where plain
// http:// calls to other ports would be blocked as mixed content).

import { createServer, request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const DIST_DIR = resolve(__dirname, '..', 'dist');
const PORT = Number(process.env.PORT ?? 8080);

// Path prefix -> local port. Keep in sync with the app's src/settings.ts.
const PROXIES = {
  '/ollama': Number(process.env.OLLAMA_PORT ?? 11434),
  '/knowledge': Number(process.env.KNOWLEDGE_PORT ?? 11435),
  '/tts': Number(process.env.TTS_PORT ?? 11436),
  '/wifi': Number(process.env.WIFI_PORT ?? 11437),
};

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function proxyTarget(urlPath) {
  for (const [prefix, port] of Object.entries(PROXIES)) {
    if (urlPath === prefix || urlPath.startsWith(`${prefix}/`)) return { prefix, port };
  }
  return null;
}

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function json(res, status, code, message) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message } }));
}

// True only for a request from the kiosk's own browser: it connects from this
// machine (loopback) to the loopback address it loaded the page from. Tailscale
// Serve also connects from loopback, but it adds forwarding/identity headers
// and keeps the visitor's own Host, so those are rejected too, as is any
// Host that is not a loopback name (which also defeats DNS rebinding).
function isKioskRequest(req) {
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? '')) return false;
  const via = Object.keys(req.headers).some(
    (h) => h.startsWith('x-forwarded-') || h.startsWith('tailscale-') || h === 'forwarded' || h === 'x-real-ip' || h === 'via'
  );
  if (via) return false;
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  return LOOPBACK_HOSTS.has(host);
}

function proxy(req, res, { prefix, port }) {
  const headers = { ...req.headers, host: `127.0.0.1:${port}` };
  // Never let a client assert who it is; only this server sets it.
  delete headers['x-dollypocket-local'];
  if (prefix === '/wifi') {
    const local = isKioskRequest(req);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // Changing Wi-Fi: kiosk screen only, and only from this app's own page
      // (browsers always send Origin on a cross-site POST), as JSON, which a
      // plain cross-site form can't send.
      if (!local) {
        return json(res, 403, 'remote_not_allowed', "For safety, Wi-Fi can only be changed on the Dolly Pocket's own screen, not from a phone or computer.");
      }
      if (req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, 'bad_origin', 'Request not allowed.');
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return json(res, 415, 'bad_request', 'Expected JSON.');
    }
    headers['x-dollypocket-local'] = local ? 'yes' : 'no';
  }
  // Ollama refuses browser requests whose Origin isn't on its allow-list (a
  // Tailscale or LAN hostname wouldn't be). Requests through here are
  // same-origin for the browser, so the backends don't need to see one.
  delete headers.origin;
  delete headers.referer;

  const upstream = request(
    {
      host: '127.0.0.1',
      port,
      method: req.method,
      path: req.url.slice(prefix.length) || '/',
      headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    }
  );
  upstream.on('error', () => {
    if (res.headersSent) {
      res.destroy();
    } else {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Nothing answered on port ${port} for ${prefix}.`);
    }
  });
  // Stopping a reply mid-stream closes the browser's request; pass that on so
  // Ollama stops generating instead of finishing into the void.
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.pipe(upstream);
}

async function serveFile(req, res, urlPath) {
  const filePath = resolve(DIST_DIR, `.${decodeURIComponent(urlPath)}`);
  // `..` segments must not reach files outside the build.
  const inside = filePath === DIST_DIR || filePath.startsWith(DIST_DIR + sep);

  try {
    if (!inside || filePath === DIST_DIR) throw new Error('not a file in dist');
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[extname(filePath)] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    try {
      const indexData = await readFile(join(DIST_DIR, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(indexData);
    } catch {
      res.writeHead(404);
      res.end(`Not found. Did you run "npx expo export --platform web" yet? Looked in ${DIST_DIR}`);
    }
  }
}

createServer((req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];
  const target = proxyTarget(urlPath);
  if (target) {
    proxy(req, res, target);
  } else {
    serveFile(req, res, urlPath).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  }
}).listen(PORT, () => {
  console.log(`Serving ${DIST_DIR} on http://localhost:${PORT}`);
});
