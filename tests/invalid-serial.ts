/**
 * The same certificate with the serial number Abralo 1.1.1 and earlier could give it: a zero
 * byte and then one under 80, which DER does not allow. Serials are always 16 bytes.
 */
export function withInvalidSerial(certPem: string) {
  const der = Buffer.from(certPem.replace(/-----[^-]+-----|\s/g, ''), 'base64');
  // version [0] { INTEGER 2 }, then INTEGER of 16 bytes: the serial.
  const at = der.indexOf(Buffer.from([0xa0, 0x03, 0x02, 0x01, 0x02, 0x02, 0x10]));
  if (at < 0) throw new Error('No 16-byte serial found');
  der[at + 7] = 0x00;
  der[at + 8] = 0x01;
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}
