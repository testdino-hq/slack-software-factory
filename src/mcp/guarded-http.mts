// SSRF guard: connects only to public addresses, checked at connect time so DNS rebinding is refused.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { isIP } from 'node:net';

const PRIVATE_V4: Array<[number, number]> = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12],
  [0xc0000000, 24], [0xc0000200, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24], [0xcb007100, 24], [0xe0000000, 3],
];

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = address.split('.').reduce((total, part) => total * 256 + Number(part), 0);
    return !PRIVATE_V4.some(([base, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
  }
  if (family === 6) {
    // Allow-list 2000::/3 on the expanded form, minus Teredo, 2001:db8::/32 and 6to4, which can reach IPv4.
    const groups = expandV6(address);
    if (!groups) return false;
    const [first, second] = groups;
    if (first < 0x2000 || first > 0x3fff) return false;
    if (first === 0x2001 && (second === 0x0000 || second === 0x0db8)) return false;
    return first !== 0x2002;
  }
  return false;
}

function expandV6(address: string): number[] | undefined {
  let text = address.toLowerCase().replace(/%.*$/, '');
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted[1].split('.').map(Number);
    text = `${text.slice(0, -dotted[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return undefined;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'), ...tail].map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN));
  return groups.length === 8 && groups.every((group) => Number.isInteger(group)) ? groups : undefined;
}

// Used by the socket itself, so the address checked is the address connected to.
type Lookup = typeof dnsLookup;
export const publicOnlyLookup = (resolve: Lookup = dnsLookup): Lookup =>
  ((hostname: string, options: unknown, callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    resolve(hostname, { ...(typeof options === 'object' && options ? options : {}), all: true }, (err: NodeJS.ErrnoException | null, found: LookupAddress[]) => {
      if (err) return callback(err, '');
      const usable = found.filter((each) => isPublicAddress(each.address));
      if (usable.length === 0 || usable.length !== found.length) return callback(Object.assign(new Error(`${hostname} is not on the public internet`), { code: 'ENOTPUBLIC' }), '');
      const all = typeof options === 'object' && options && (options as { all?: boolean }).all;
      return all ? callback(null, usable) : callback(null, usable[0].address, usable[0].family);
    });
  }) as unknown as Lookup;

export type Answer = { status: number; headers: Record<string, string | string[] | undefined>; body: AsyncIterable<Buffer> };

// Never follows a redirect: the key would go with it.
export function post(url: URL, headers: Record<string, string>, body: string, timeoutMs: number, resolve?: Lookup): Promise<Answer> {
  if (url.protocol !== 'https:') return Promise.reject(new Error('only an https address can be connected to'));
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(url.hostname.replace(/^\[|\]$/g, ''))) return Promise.reject(new Error(`${url.hostname} is not on the public internet`));
  return new Promise((done, failed) => {
    const sent = request(url, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, lookup: publicOnlyLookup(resolve), timeout: timeoutMs }, (response) => {
      done({ status: response.statusCode ?? 0, headers: response.headers, body: response as AsyncIterable<Buffer> });
    });
    sent.on('timeout', () => sent.destroy(new Error('no answer in time')));
    sent.on('error', failed);
    sent.end(body);
  });
}
