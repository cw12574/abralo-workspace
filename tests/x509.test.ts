import { X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { beforeEach, expect, it, vi } from 'vitest';

// The serial number is the only random bytes a certificate asks for, so the test chooses them.
const chosen = vi.hoisted(() => ({ start: [] as number[] }));
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>();
  return {
    ...real,
    randomBytes: (size: number) => {
      const bytes = real.randomBytes(size);
      chosen.start.forEach((b, i) => (bytes[i] = b));
      return bytes;
    },
  };
});
const { authorityWorks, createAuthority, issueServerCertificate } = await import('../apps/service/src/x509.js');

beforeEach(() => void (chosen.start = []));

it.each([
  ['a zero byte then a low one, invalid before 1.1.2', [0x00, 0x01]],
  ['the same once its top bit is cleared', [0x80, 0x7f]],
  ['a zero byte then a high one', [0x00, 0x80]],
  ['all zeros', Array(16).fill(0x00)],
  ['all ones', Array(16).fill(0xff)],
])('makes certificates tools can read when the random serial is %s', (_name, start) => {
  chosen.start = start;
  const authority = createAuthority();
  expect(authorityWorks(authority)).toBe(true);
  const leaf = issueServerCertificate(authority, 'api.example.com');
  const ca = new X509Certificate(authority.certPem);
  const cert = new X509Certificate(leaf.certPem);
  for (const c of [ca, cert]) {
    expect(c.serialNumber).toMatch(/^[4-7][0-9A-F]{31}$/);
    expect(c.verify(ca.publicKey)).toBe(true);
  }
  expect(() => createSecureContext({ key: leaf.keyPem, cert: leaf.certPem, ca: authority.certPem })).not.toThrow();
});
