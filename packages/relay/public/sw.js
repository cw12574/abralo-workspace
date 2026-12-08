/*
 * Abralo on your phone.
 *
 * Once this phone is paired, every request the page makes goes through the
 * encrypted tunnel to Abralo on your computer, so the phone runs the very same
 * app. When the computer is asleep, the phone shows that calmly and reconnects
 * as soon as it wakes. Alerts arrive as web push, straight from the computer.
 */
importScripts('/_phone/tunnel.js');

const SHELL = 'abralo-shell-v1';
const ASSETS = 'abralo-assets-v1';
const SHELL_FILES = ['/', '/_phone/tunnel.js', '/_phone/phone.js', '/_phone/phone.css', '/_phone/icon.svg', '/_phone/icon-180.png'];
const T = self.AbraloTunnel;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.addAll(SHELL_FILES.map((path) => new Request(path, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n !== SHELL && n !== ASSETS).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

/** The phone's own pages and files, never sent through the tunnel. */
const shellPath = (path) => path === '/sw.js' || path === '/pair' || path.startsWith('/_phone/') || path.startsWith('/v1/') || path === '/healthz';

const shellPage = async () => (await caches.match('/', { cacheName: SHELL })) || fetch('/');

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // The pairing hand-off page must never reach the network: its cookie carries this phone's keys.
  if (url.pathname === '/pair-handoff') return event.respondWith(shellPage());
  if (shellPath(url.pathname)) return;
  event.respondWith(viaComputer(event.request, url));
});

async function viaComputer(request, url) {
  const pairing = await T.loadPairing().catch(() => null);
  if (!pairing) return request.mode === 'navigate' ? shellPage() : fetch(request);
  // Built files are named by their content, so a copy is always right and makes Abralo open instantly.
  const immutable = request.method === 'GET' && url.pathname.startsWith('/assets/');
  if (immutable) {
    const hit = await caches.match(request, { cacheName: ASSETS });
    if (hit) return hit;
  }
  try {
    const call = await T.fromRequest(request);
    const response = await T.call(pairing, call, request.signal);
    if (immutable && response.ok) {
      const copy = response.clone();
      caches.open(ASSETS).then((cache) => cache.put(request, copy)).catch(() => {});
    }
    return response;
  } catch (error) {
    if (error && error.unpaired) await notifyPages({ type: 'abralo-unpaired' });
    if (request.mode === 'navigate') return shellPage();
    const state = error && error.unpaired ? 'unpaired' : error && error.offline ? 'offline' : 'unreachable';
    return new Response(JSON.stringify({ error: messageFor(state), phone: state }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'x-abralo-phone': state },
    });
  }
}

function messageFor(state) {
  if (state === 'unpaired') return 'This phone was disconnected from Abralo.';
  if (state === 'offline') return 'Your computer is asleep or offline.';
  return "Can't reach Abralo right now.";
}

async function notifyPages(message) {
  for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage(message);
}

// Alerts, exactly as Abralo on the computer shows them.
self.addEventListener('push', (event) => {
  const p = event.data ? event.data.json() : {};
  event.waitUntil(
    self.registration.showNotification(p.title || 'Abralo', {
      body: p.body || 'You have a new message.',
      tag: p.id,
      icon: '/_phone/icon-180.png',
      badge: '/_phone/icon-180.png',
      silent: !!p.silent,
      data: p,
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const p = event.notification.data || {};
  const url = new URL('/', self.location.origin);
  if (p.conversationId) url.searchParams.set('conversation', p.conversationId);
  if (p.threadId) url.searchParams.set('thread', p.threadId);
  if (p.id) url.searchParams.set('message', p.id);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windows) => {
      const existing = windows.find((w) => w.url.startsWith(self.location.origin));
      if (existing) {
        await existing.navigate(url.href).catch(() => {});
        return existing.focus();
      }
      return self.clients.openWindow(url.href);
    }),
  );
});
