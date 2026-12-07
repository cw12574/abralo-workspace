import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

/**
 * The Abralo relay protocol, shared by the relay and by each Abralo.
 *
 * A space is an ordered log of encrypted events. Every member holds the space
 * key; the relay never does. Each device signs its requests and its events with
 * its own Ed25519 key, so the relay can check membership and members can check
 * who wrote what, while the relay sees only ciphertext.
 */
export const PROTOCOL_VERSION = 1;
/** Largest stored event the relay accepts, in bytes of request body. */
export const MAX_EVENT_BYTES = 64 * 1024;
/** Requests signed more than this far from the relay's clock are refused. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;

export const b64 = (value: Buffer | Uint8Array) => Buffer.from(value).toString('base64url');
export const unb64 = (value: string) => Buffer.from(value, 'base64url');
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export interface DeviceKey {
  /** Base64url SPKI DER of the public key: the device's identity. */
  id: string;
  /** Base64url PKCS8 DER of the private key. Keep secret. */
  secret: string;
}

export function newDevice(): DeviceKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    id: b64(publicKey.export({ type: 'spki', format: 'der' })),
    secret: b64(privateKey.export({ type: 'pkcs8', format: 'der' })),
  };
}

const publicKeys = new Map<string, KeyObject>();
export function publicKey(device: string) {
  let key = publicKeys.get(device);
  if (!key) {
    key = createPublicKey({ key: unb64(device), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Device keys must be Ed25519.');
    if (publicKeys.size > 10000) publicKeys.clear();
    publicKeys.set(device, key);
  }
  return key;
}

export function signText(device: DeviceKey, text: string) {
  return b64(
    sign(null, Buffer.from(text), createPrivateKey({ key: unb64(device.secret), format: 'der', type: 'pkcs8' })),
  );
}

export function verifyText(device: string, text: string, signature: string) {
  try {
    return verify(null, Buffer.from(text), publicKey(device), unb64(signature));
  } catch {
    return false;
  }
}

const requestText = (method: string, path: string, time: string, body: string) =>
  `abralo-relay/${PROTOCOL_VERSION}\n${method.toUpperCase()}\n${path}\n${time}\n${sha256(body)}`;

/** Headers proving this device sent exactly this request, just now. */
export function signRequest(device: DeviceKey, method: string, path: string, body = '') {
  const time = String(Date.now());
  return {
    'abralo-device': device.id,
    'abralo-time': time,
    'abralo-signature': signText(device, requestText(method, path, time, body)),
  };
}

/** Returns the signing device, or null when the request is unsigned, stale or forged. */
export function verifyRequest(
  headers: Record<string, string | string[] | undefined>,
  method: string,
  path: string,
  body: string,
  clock = Date.now(),
) {
  const one = (name: string) => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const device = one('abralo-device'),
    time = one('abralo-time'),
    signature = one('abralo-signature');
  if (!device || !time || !signature || !/^\d{10,16}$/.test(time)) return null;
  if (Math.abs(clock - Number(time)) > CLOCK_SKEW_MS) return null;
  return verifyText(device, requestText(method, path, time, body), signature) ? device : null;
}

/** What the relay stores and delivers: ciphertext plus the author's signature. */
export interface Envelope {
  id: string;
  device: string;
  ct: string;
  sig: string;
}

const envelopeText = (space: string, id: string, device: string, ct: string) =>
  `abralo-event/${PROTOCOL_VERSION}\n${space}\n${id}\n${device}\n${ct}`;

export function seal(space: string, key: Buffer, device: DeviceKey, id: string, plain: unknown): Envelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${space}\n${id}\n${device.id}`));
  const body = Buffer.concat([cipher.update(JSON.stringify(plain)), cipher.final()]);
  const ct = b64(Buffer.concat([iv, cipher.getAuthTag(), body]));
  return { id, device: device.id, ct, sig: signText(device, envelopeText(space, id, device.id, ct)) };
}

/** Throws unless the envelope was written by its stated device with this space's key. */
export function open<T = any>(space: string, key: Buffer, envelope: Envelope): T {
  if (!verifyText(envelope.device, envelopeText(space, envelope.id, envelope.device, envelope.ct), envelope.sig))
    throw new Error('Event signature is invalid.');
  const raw = unb64(envelope.ct);
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${space}\n${envelope.id}\n${envelope.device}`));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString());
}

/** Everything a friend needs to join, carried after the # of the invite link. */
export interface Invite {
  v: number;
  /** Relay base URL. */
  r: string;
  /** Space id. */
  s: string;
  /** Single-use join token. */
  t: string;
  /** Space key, base64url. */
  k: string;
  /** Inviter's display name, shown before joining. */
  n: string;
}

export function encodeInvite(invite: Invite) {
  return b64(Buffer.from(JSON.stringify(invite)));
}

export function decodeInvite(value: string): Invite {
  // Accept a whole link, a #fragment or the bare code.
  const code = value.trim().replace(/^.*#(?:join=)?/, '');
  let invite: any;
  try {
    invite = JSON.parse(unb64(code).toString());
  } catch {
    throw new Error('That invite link is incomplete. Copy the whole link and try again.');
  }
  if (
    invite?.v !== PROTOCOL_VERSION ||
    typeof invite.r !== 'string' ||
    !/^https?:\/\//.test(invite.r) ||
    !/^[A-Za-z0-9_-]{16,64}$/.test(invite.s || '') ||
    !/^[A-Za-z0-9_-]{16,64}$/.test(invite.t || '') ||
    unb64(invite.k || '').length !== 32 ||
    typeof invite.n !== 'string'
  )
    throw new Error('That invite link is incomplete. Copy the whole link and try again.');
  return { ...invite, n: invite.n.slice(0, 80) };
}
