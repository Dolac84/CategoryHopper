'use strict';
/* public/sw.js — the shell cache that lets the installed app open as its own
 * window, and says so honestly when the local server is not running.
 *
 * Rules, because a service worker that guesses is worse than none:
 *   - the shell (page, script, styles, manifest, icons) is cached; the API
 *     never is, so state is always the server's answer, never a stale copy
 *   - the cache has a version in its name, and an update deletes the others
 *   - the shell is network first with no-store, cache only as the fallback:
 *     after an update the page must get the new version's files at once, not
 *     the previous worker's cached ones. index.html points at versioned asset
 *     URLs (/app.js?v=2.3.2), which the old cache does not hold anyway
 *   - a navigation takes the network first: if the server is down, the page
 *     must say "server not running", not open a frozen copy of yesterday
 */

const VERSION = 'v2.3.2';
const ASSET_VERSION = VERSION.replace(/^v/, '');
const SHELL_CACHE = 'categoryhopper-shell-' + VERSION;

const SHELL = [
  '/',
  '/index.html',
  '/app.js?v=' + ASSET_VERSION,
  '/styles.css?v=' + ASSET_VERSION,
  '/offline.html',
  '/manifest.webmanifest',
  '/icons/icon.ico',
  '/icons/icon-48.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-192.png',
  '/icons/maskable-512.png',
  '/icons/mark.svg?v=' + ASSET_VERSION,
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // Fetch each entry fresh (no-store: never seed a new cache from an old
    // HTTP copy) and add them one by one so one bad entry cannot block
    // install.
    await Promise.all(SHELL.map(async (url) => {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (res && res.ok) await cache.put(url, res);
      } catch { /* one missing entry must not stop the worker */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter((n) => n.startsWith('categoryhopper-shell-') && n !== SHELL_CACHE)
      .map((n) => caches.delete(n)));
    await self.clients.claim();
    // Tell pages already open that the shell moved on; a page running an
    // older build reloads itself once.
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      try { client.postMessage({ type: 'categoryhopper-shell', version: VERSION }); } catch { /* gone */ }
    }
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;      // Steam art: browser cache handles it
  if (url.pathname.startsWith('/api/')) return;         // never cached, never intercepted

  // Navigations: network first, cache as the fallback, then the offline page.
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req, { cache: 'no-store' });
        const cache = await caches.open(SHELL_CACHE);
        cache.put('/index.html', fresh.clone()).catch(() => {});
        return fresh;
      } catch {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match('/index.html'))
          || (await cache.match('/offline.html'))
          || new Response('CategoryHopper cannot reach its local server.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
      }
    })());
    return;
  }

  // Everything else in the shell: network first with no-store, cache only if
  // the server cannot be reached. A stale page is worse than a slow one.
  event.respondWith((async () => {
    try {
      const fresh = await fetch(req, { cache: 'no-store' });
      if (fresh && fresh.ok) {
        const cache = await caches.open(SHELL_CACHE);
        cache.put(req, fresh.clone()).catch(() => {});
      }
      return fresh;
    } catch {
      const cache = await caches.open(SHELL_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      return new Response('', { status: 504 });
    }
  })());
});
