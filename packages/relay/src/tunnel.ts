import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Phone access: an end-to-end encrypted HTTP tunnel through the relay.
 *
 * A phone and the computer running Abralo share a space and its key, set up by
 * scanning a QR code. The phone sends each HTTP request as a sealed, signed
 * envelope (see `seal` in protocol.ts). The relay hands it to the computer,
 * which answers with a stream of sealed frames that the relay pipes straight
 * back. The relay sees sizes and timing, never contents.
 *
 * Reply frames are `[u32 length][iv 12][tag 16][ciphertext]`. Each frame's
 * additional data binds it to its space, call and position, and marks the last
 * one, so the relay cannot reorder, splice or cut a reply short unnoticed.
 *
 * The phone side implements the same format with WebCrypto in
 * packages/relay/public/tunnel.js; keep the two in step.
 */
export const TUNNEL_VERSION = 1;
/** Largest request body a phone may send through the tunnel, before encryption. */
export const MAX_CALL_BODY = 5 * 1024 * 1024;
/** Largest sealed call the relay accepts. */
export const MAX_CALL_BYTES = 8 * 1024 * 1024;
/** Largest plaintext in one reply frame. */
export const MAX_FRAME = 256 * 1024;
/** A call older than this is refused, so a captured call cannot be replayed later. */
export const CALL_WINDOW_MS = 2 * 60 * 1000;

/** What a phone sends, inside the sealed envelope. */
export interface CallRequest {
  v: number;
  /** When the phone made the call, ms since epoch. */
  t: number;
  method: string;
  /** Path and query on the computer's Abralo, starting with a single '/'. */
  path: string;
  headers: Record<string, string>;
  /** Base64 request body. */
  body?: string;
  /** Sent once, straight after pairing: the name this phone shows in Abralo. */
  hello?: { name: string };
}

/** The first frame of every reply. */
export interface ReplyHead {
  status: number;
  headers: Record<string, string>;
}

export const frameAad = (space: string, call: string, seq: number, last: boolean) =>
  Buffer.from(`abralo-reply/${TUNNEL_VERSION}\n${space}\n${call}\n${seq}\n${last ? 1 : 0}`);

export function sealFrame(key: Buffer, space: string, call: string, seq: number, last: boolean, plain: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(frameAad(space, call, seq, last));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const out = Buffer.alloc(4 + 1 + 12 + 16 + ct.length);
  out.writeUInt32BE(1 + 12 + 16 + ct.length, 0);
  out[4] = last ? 1 : 0;
  iv.copy(out, 5);
  cipher.getAuthTag().copy(out, 17);
  ct.copy(out, 33);
  return out;
}

/**
 * Reads sealed frames back, in order. Throws on any frame that was altered,
 * moved or replayed, and `done` is only true once the marked last frame arrived.
 */
export class FrameReader {
  private buffer = Buffer.alloc(0);
  private seq = 0;
  done = false;
  constructor(
    private key: Buffer,
    private space: string,
    private call: string,
  ) {}
  push(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const frames: Buffer[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length < 29 || length > MAX_FRAME + 64) throw new Error('Reply frame is malformed.');
      if (this.buffer.length < 4 + length) break;
      if (this.done) throw new Error('Reply continued after its last frame.');
      const frame = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const last = frame[0] === 1;
      const decipher = createDecipheriv('aes-256-gcm', this.key, frame.subarray(1, 13));
      decipher.setAAD(frameAad(this.space, this.call, this.seq++, last));
      decipher.setAuthTag(frame.subarray(13, 29));
      frames.push(Buffer.concat([decipher.update(frame.subarray(29)), decipher.final()]));
      if (last) this.done = true;
    }
    return frames;
  }
}

/** Only plain absolute paths on the computer itself: no scheme, host or `//`. */
export function safeTunnelPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 4096 &&
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !/[\\\s]/.test(path) &&
    !/^\/[^/?#]*:/.test(path)
  );
}
