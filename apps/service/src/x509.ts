import { X509Certificate, createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/**
 * Just enough X.509 to give Abralo's key proxy its own certificate authority:
 * an ECDSA P-256 root, and short-lived certificates for the sites it adds keys for.
 * Includes the extensions strict verifiers (such as Python 3.13) require.
 */

const len = (n: number) => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag: number, value: Buffer) => Buffer.concat([Buffer.from([tag]), len(value.length), value]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const integer = (value: Buffer) => tlv(0x02, value[0] & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
const bool = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xff : 0]));
const octet = (value: Buffer) => tlv(0x04, value);
const bits = (value: Buffer, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), value]));
const utf8 = (value: string) => tlv(0x0c, Buffer.from(value, 'utf8'));
const explicit = (n: number, value: Buffer) => tlv(0xa0 + n, value);
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [a * 40 + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
};
const time = (date: Date) => {
  // UTCTime until 2049, GeneralizedTime after.
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
  return date.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(iso.slice(2))) : tlv(0x18, Buffer.from(iso));
};
const name = (cn: string) => seq(set(seq(oid('2.5.4.3'), utf8(cn))), set(seq(oid('2.5.4.10'), utf8('Abralo'))));
const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));
const extension = (id: string, value: Buffer, critical = false) =>
  seq(oid(id), ...(critical ? [bool(true)] : []), octet(value));

/** The public key's bit string, hashed: the standard key identifier. */
function keyId(spki: Buffer) {
  // SPKI = SEQ { AlgorithmIdentifier, BIT STRING }. For P-256 the key is the last 65 bytes.
  return createHash('sha1').update(spki.subarray(spki.length - 65)).digest();
}

export interface Issued {
  certPem: string;
  keyPem: string;
}

function certificate(opts: {
  subject: string;
  issuer: string;
  publicKey: KeyObject;
  signer: KeyObject;
  issuerSpki: Buffer;
  days: number;
  ca: boolean;
  dns?: string[];
}) {
  const spki = opts.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const start = new Date(Date.now() - 60 * 60 * 1000);
  const end = new Date(Date.now() + opts.days * 86400000);
  const exts = opts.ca
    ? [
        extension('2.5.29.19', seq(bool(true)), true),
        extension('2.5.29.15', bits(Buffer.from([0x06]), 1), true),
        extension('2.5.29.14', octet(keyId(spki))),
      ]
    : [
        extension('2.5.29.19', seq(), true),
        extension('2.5.29.15', bits(Buffer.from([0x80]), 7), true),
        extension('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1'))),
        extension('2.5.29.17', seq(...(opts.dns || []).map((d) => tlv(0x82, Buffer.from(d, 'ascii'))))),
        extension('2.5.29.14', octet(keyId(spki))),
        extension('2.5.29.35', seq(tlv(0x80, keyId(opts.issuerSpki)))),
      ];
  // Positive, and never starting with a zero byte: DER allows no padding, so a certificate
  // whose serial began 00 and then a byte under 80 could not be read by anything.
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ecdsaSha256,
    name(opts.issuer),
    seq(time(start), time(end)),
    name(opts.subject),
    spki,
    explicit(3, seq(...exts)),
  );
  const signature = sign('sha256', tbs, opts.signer);
  return seq(tbs, ecdsaSha256, bits(signature));
}

const pem = (label: string, der: Buffer) =>
  `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;

export function createAuthority(commonName = 'Abralo key proxy'): Issued {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const der = certificate({ subject: commonName, issuer: commonName, publicKey, signer: privateKey, issuerSpki: spki, days: 3650, ca: true });
  return { certPem: pem('CERTIFICATE', der), keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}

/**
 * Whether a saved authority can be read and matches its key. Until 1.1.1, about 1 in 256
 * was made with an invalid serial number, and no tool could use it.
 */
export function authorityWorks(authority: Issued) {
  try {
    return new X509Certificate(authority.certPem).checkPrivateKey(createPrivateKey(authority.keyPem));
  } catch {
    return false;
  }
}

export function issueServerCertificate(authority: Issued, host: string, issuerName = 'Abralo key proxy'): Issued {
  const caKey = createPrivateKey(authority.keyPem);
  const caSpki = new X509Certificate(authority.certPem).publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = certificate({ subject: host, issuer: issuerName, publicKey, signer: caKey, issuerSpki: caSpki, days: 30, ca: false, dns: [host] });
  return { certPem: pem('CERTIFICATE', der), keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}
