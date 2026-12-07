import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { z } from 'zod';

// Checks a public page with plain code, so a watch costs no AI until something matters.
export const pageCheck = z.discriminatedUnion('type', [
  z.object({ type: z.literal('change') }),
  z.object({
    type: z.literal('contains'),
    text: z.string().min(1).max(300),
    present: z.boolean().default(true),
  }),
  z.object({
    type: z.literal('number'),
    after: z.string().max(200).default('').describe('Text shown just before the number on the page'),
    jsonPath: z.string().max(200).optional().describe('For JSON pages, a dotted path such as data.price'),
    below: z.number().optional(),
    above: z.number().optional(),
  }),
]);
export type PageCheck = z.infer<typeof pageCheck>;
export type Reading = { value: string; matched: boolean; number?: number };

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(net, bits, 'ipv4');
// Only global unicast IPv6 is public; transition ranges inside it can reach private IPv4.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const)
  blocked.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(address: string) {
  if (isIP(address) === 4) return !blocked.check(address, 'ipv4');
  return isIP(address) === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

export function watchUrl(input: string) {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('Use a full web address, such as https://example.com/page.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Use a public http or https address without a username or password.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new Error('Watches can only read public web pages.');
  url.hash = '';
  return url;
}

type Page = { body: string; json: boolean };

function get(url: URL, pinned: { address: string; family: number }, ms: number) {
  return new Promise<Page | { redirect: string }>((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      url,
      {
        agent: false,
        headers: {
          accept: 'text/html,application/json,text/plain',
          'accept-encoding': 'identity',
          'user-agent': 'AbraloWatch/1.0',
        },
        // Connect to the address that was checked, so a second lookup cannot change it.
        lookup: (_host: any, options: any, done: any) =>
          options?.all ? done(null, [pinned]) : done(null, pinned.address, pinned.family),
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ redirect: res.headers.location });
        }
        if (status !== 200) {
          res.resume();
          return reject(new Error(`The page answered with status ${status}.`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2_000_000) req.destroy(new Error('The page is too large to watch.'));
          else chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            body: Buffer.concat(chunks).toString('utf8'),
            json: /json/i.test(String(res.headers['content-type'])),
          }),
        );
        res.on('error', reject);
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('The page took too long to respond.')), ms);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end();
  });
}

export async function fetchPage(input: string): Promise<Page> {
  let url = watchUrl(input);
  const deadline = Date.now() + 20000;
  for (let hop = 0; hop < 6; hop++) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const found = isIP(host)
      ? [{ address: host, family: isIP(host) }]
      : await lookup(host, { all: true });
    if (!found.length || found.some((a) => !isPublicAddress(a.address)))
      throw new Error('Watches can only read public web pages.');
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('The page took too long to respond.');
    const result = await get(url, found[0], left);
    if (!('redirect' in result)) return result;
    url = watchUrl(new URL(result.redirect, url).href);
  }
  throw new Error('The page redirects too many times.');
}

export function visibleText(html: string) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&pound;|&#163;/gi, '£')
    .replace(/&euro;/gi, '€')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function readPage(page: Page, check: PageCheck): Reading {
  const text = page.json ? page.body : visibleText(page.body);
  if (!text) throw new Error('The page has no readable text.');
  if (check.type === 'change')
    return { value: createHash('sha256').update(text).digest('hex').slice(0, 24), matched: false };
  if (check.type === 'contains') {
    const found = text.toLowerCase().includes(check.text.toLowerCase());
    return { value: found ? 'present' : 'absent', matched: found === check.present };
  }
  let raw: unknown;
  if (check.jsonPath) {
    let node: any;
    try {
      node = JSON.parse(page.body);
    } catch {
      throw new Error('The page is not JSON.');
    }
    for (const part of check.jsonPath.split('.'))
      node = node !== null && typeof node === 'object' && Object.hasOwn(node, part) ? node[part] : undefined;
    raw = node;
  } else {
    const at = text.toLowerCase().indexOf(check.after.toLowerCase());
    if (at < 0) throw new Error(`"${check.after}" is no longer on the page.`);
    raw = text.slice(at + check.after.length, at + check.after.length + 200).match(/-?\d[\d,]*(?:\.\d+)?/)?.[0];
  }
  const number =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.replace(/,/g, '')) : NaN;
  if (!Number.isFinite(number)) throw new Error('No number was found where expected.');
  return {
    value: String(number),
    number,
    matched: check.below !== undefined ? number < check.below : number > check.above!,
  };
}
