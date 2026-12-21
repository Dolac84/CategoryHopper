'use strict';
/* public/sw.js — the shell cache that lets the installed app open as its own
 * window, and says so honestly when the local server is not running.
 *
 * Rules, because a service worker that guesses is worse than none:
 *   - the shell (page, script, styles, manifest, icons) is cached; the API
 *     never is, so state is always the server's answer, never a stale copy
 *   - the cache has a version in its name, and an update deletes the others
 *   - a navigation takes the network first: if the server is down, the page
 *     must say "server not running", not open a frozen copy of yesterday
 */

const VERSION = 'v2.2.0';
const SHELL_CACHE = 'categoryhopper-shell-' + VERSION;

const SHELL = [
  '/',
  '/index.html',
  '/app.js',
  '/styles.css',
  '/offline.html',
  '/manifest.webmanifest',
  '/icons/icon.ico',
  '/icons/icon-48.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-192.png',
  '/icons/maskable-512.png',
  '/icons/mark-white.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // addAll fails as a unit; add each so one bad entry cannot block install.
    await Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})));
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
        const fresh = await fetch(req);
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

  // Everything else in the shell: cache first, refreshed in the background.
  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const hit = await cache.match(req);
    if (hit) {
      fetch(req).then((res) => {
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      }).catch(() => {});
      return hit;
    }
    try {
      return await fetch(req);
    } catch {
      return new Response('', { status: 504 });
    }
  })());
});
