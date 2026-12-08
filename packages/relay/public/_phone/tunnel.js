/*
 * Abralo phone tunnel, the phone half of packages/relay/src/tunnel.ts and protocol.ts.
 * Plain script: loaded by the service worker (importScripts) and by the pairing page.
 * Keep the formats here in step with the TypeScript originals.
 */
(function (global) {
  'use strict';
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const VERSION = 1;
  const MAX_FRAME = 256 * 1024;

  const b64 = (bytes) => {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const unb64 = (text) => {
    const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  };
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const sha256 = async (text) => hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  const randomId = (n = 18) => b64(crypto.getRandomValues(new Uint8Array(n)));
  const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };

  // ------------------------------------------------------------------ storage

  const DB = 'abralo-phone';
  const idb = () =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const store = async (mode, fn) => {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const out = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  };
  const loadPairing = () => store('readonly', (s) => s.get('pairing'));
  const savePairing = (value) => store('readwrite', (s) => s.put(value, 'pairing'));
  const forgetPairing = () => store('readwrite', (s) => s.delete('pairing'));

  // --------------------------------------------------------------- the device

  /** A new Ed25519 identity for this phone. The secret stays on the phone. */
  async function newDevice() {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    return {
      id: b64(await crypto.subtle.exportKey('spki', pair.publicKey)),
      secret: b64(await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
    };
  }

  /** Keys imported once per worker; the private key is never extractable once loaded. */
  let loaded = null;
  async function keys(pairing) {
    if (loaded && loaded.pairing === pairing) return loaded;
    loaded = {
      pairing,
      sign: await crypto.subtle.importKey('pkcs8', unb64(pairing.secret), { name: 'Ed25519' }, false, ['sign']),
      aes: await crypto.subtle.importKey('raw', unb64(pairing.key), 'AES-GCM', false, ['encrypt', 'decrypt']),
    };
    return loaded;
  }

  const signText = async (k, text) => b64(await crypto.subtle.sign({ name: 'Ed25519' }, k.sign, enc.encode(text)));

  async function signRequest(k, device, method, path, body) {
    const time = String(Date.now());
    const text = `abralo-relay/${VERSION}\n${method.toUpperCase()}\n${path}\n${time}\n${await sha256(body || '')}`;
    return { 'abralo-device': device, 'abralo-time': time, 'abralo-signature': await signText(k, text) };
  }

  /** protocol.ts `seal`: AES-256-GCM with iv|tag|body layout, signed by this device. */
  async function seal(k, space, device, id, plain) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const out = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: enc.encode(`${space}\n${id}\n${device}`) },
        k.aes,
        enc.encode(JSON.stringify(plain)),
      ),
    );
    const ct = b64(concat(iv, out.subarray(out.length - 16), out.subarray(0, out.length - 16)));
    const sig = await signText(k, `abralo-event/${VERSION}\n${space}\n${id}\n${device}\n${ct}`);
    return { id, device, ct, sig };
  }

  // ------------------------------------------------------------------- relay

  async function relay(pairing, method, path, body) {
    const k = await keys(pairing);
    const text = body === undefined ? '' : JSON.stringify(body);
    return fetch(pairing.relay + path, {
      method,
      headers: { 'content-type': 'application/json', ...(await signRequest(k, pairing.device, method, path, text)) },
      body: text || undefined,
      cache: 'no-store',
    });
  }

  /** Joins the space from a scanned code, as a brand-new device. */
  async function join(invite) {
    const device = await newDevice();
    const pairing = {
      relay: invite.r,
      space: invite.s,
      key: invite.k,
      device: device.id,
      secret: device.secret,
      computer: invite.n,
      pairedAt: Date.now(),
    };
    const res = await relay(pairing, 'POST', `/v1/spaces/${invite.s}/join`, { token: invite.t });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(error.error || 'This code has expired. Show a new one on your computer.');
    }
    return pairing;
  }

  async function status(pairing) {
    try {
      const res = await relay(pairing, 'GET', `/v1/spaces/${pairing.space}/online`);
      if (res.status === 403 || res.status === 404) return { online: false, paired: false };
      if (!res.ok) return { online: false, paired: true, unreachable: true };
      return await res.json();
    } catch {
      return { online: false, paired: true, unreachable: true };
    }
  }

  // -------------------------------------------------------------------- calls

  /**
   * One HTTP request to the computer's Abralo, end to end encrypted.
   * Resolves to a Response whose body streams as the computer answers.
   */
  async function call(pairing, request, signal) {
    const k = await keys(pairing);
    const id = randomId();
    const plain = { v: VERSION, t: Date.now(), ...request };
    const envelope = await seal(k, pairing.space, pairing.device, id, plain);
    const path = `/v1/spaces/${pairing.space}/calls`;
    const text = JSON.stringify(envelope);
    const res = await fetch(pairing.relay + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await signRequest(k, pairing.device, 'POST', path, text)) },
      body: text,
      cache: 'no-store',
      signal,
    });
    if (res.status !== 200 || !res.body) {
      const info = await res.json().catch(() => ({}));
      const error = new Error(info.error || `relay ${res.status}`);
      error.offline = res.status === 503 && info.paired !== false;
      error.unpaired = res.status === 403 || res.status === 404 || info.paired === false;
      error.timeout = res.status === 504;
      throw error;
    }
    return open(k, pairing.space, id, res.body);
  }

  /** Reads sealed reply frames: the head becomes the Response, the rest its body. */
  async function open(k, space, id, body) {
    const reader = body.getReader();
    let buffer = new Uint8Array(0);
    let seq = 0;
    let done = false;
    const next = async () => {
      for (;;) {
        if (buffer.length >= 4) {
          const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(0);
          if (length < 29 || length > MAX_FRAME + 64) throw new Error('Reply frame is malformed.');
          if (buffer.length >= 4 + length) {
            if (done) throw new Error('Reply continued after its last frame.');
            const frame = buffer.subarray(4, 4 + length);
            buffer = buffer.slice(4 + length);
            const last = frame[0] === 1;
            const aad = enc.encode(`abralo-reply/${VERSION}\n${space}\n${id}\n${seq++}\n${last ? 1 : 0}`);
            const plain = new Uint8Array(
              await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: frame.subarray(1, 13), additionalData: aad },
                k.aes,
                concat(frame.subarray(29), frame.subarray(13, 29)),
              ),
            );
            if (last) done = true;
            return { plain, last };
          }
        }
        const { value, done: ended } = await reader.read();
        if (ended) {
          if (!done) throw new Error('The reply was cut short.');
          return null;
        }
        buffer = concat(buffer, value);
      }
    };
    const first = await next();
    if (!first) throw new Error('Empty reply.');
    const head = JSON.parse(dec.decode(first.plain));
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          if (done) return controller.close();
          const frame = await next();
          if (!frame) return controller.close();
          if (frame.plain.length) controller.enqueue(frame.plain);
          if (frame.last) controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
      cancel() {
        return reader.cancel().catch(() => {});
      },
    });
    const nullBody = head.status === 204 || head.status === 304;
    if (first.last || nullBody) {
      await reader.cancel().catch(() => {});
      return new Response(nullBody ? null : '', { status: head.status, headers: head.headers });
    }
    return new Response(stream, { status: head.status, headers: head.headers });
  }

  /** Copies a page's request into a call. */
  async function fromRequest(request) {
    const url = new URL(request.url);
    const headers = {};
    for (const name of ['accept', 'content-type', 'last-event-id', 'x-workspace-request', 'range', 'if-none-match']) {
      const value = request.headers.get(name);
      if (value) headers[name] = value;
    }
    const out = { method: request.method, path: url.pathname + url.search, headers };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const body = new Uint8Array(await request.arrayBuffer());
      if (body.length) out.body = b64(body);
    }
    return out;
  }

  /** Decodes the code after the # of a pairing link. */
  function decodeInvite(fragment) {
    const code = String(fragment || '').replace(/^#/, '');
    let invite;
    try {
      invite = JSON.parse(dec.decode(unb64(code)));
    } catch {
      throw new Error('That code is incomplete. Scan it again from your computer.');
    }
    if (invite?.v !== 1 || typeof invite.r !== 'string' || !invite.s || !invite.t || unb64(invite.k || '').length !== 32)
      throw new Error('That code is incomplete. Scan it again from your computer.');
    return invite;
  }

  global.AbraloTunnel = {
    b64,
    unb64,
    join,
    call,
    status,
    fromRequest,
    decodeInvite,
    loadPairing,
    savePairing,
    forgetPairing,
    supported: () => !!(global.crypto && crypto.subtle && global.indexedDB && global.ReadableStream),
  };
})(self);
