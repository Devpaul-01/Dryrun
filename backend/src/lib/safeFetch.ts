import axios from 'axios';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { ApiError } from './apiError';

/**
 * AUDIT FIX (PF-01): server-side fetch of user-supplied URLs.
 *
 * 1. A complete blocklist of non-public addresses (loopback, private, link-local, CGNAT, benchmarking,
 *    documentation, multicast, reserved/broadcast, unspecified, NAT64, IPv4-mapped IPv6, ...).
 * 2. The check happens in the socket's own DNS `lookup`, i.e. on the exact address the connection is then
 *    made to. That closes the DNS-rebinding window: there is no second resolution to poison.
 * 3. Only http(s) on ports 80/443, no embedded credentials, redirects re-validated hop by hop,
 *    bounded size/time, and no environment proxy (which would move the connection, and this check, elsewhere).
 */
const BLOCKED = new net.BlockList();
const v4 = (net: string, prefix: number) => BLOCKED.addSubnet(net, prefix, 'ipv4');
v4('0.0.0.0', 8); // "this host"
v4('10.0.0.0', 8);
v4('100.64.0.0', 10); // CGNAT
v4('127.0.0.0', 8);
v4('169.254.0.0', 16); // link-local, cloud metadata
v4('172.16.0.0', 12);
v4('192.0.0.0', 24); // IETF protocol assignments
v4('192.0.2.0', 24); // TEST-NET-1
v4('192.88.99.0', 24); // 6to4 relay
v4('192.168.0.0', 16);
v4('198.18.0.0', 15); // benchmarking
v4('198.51.100.0', 24); // TEST-NET-2
v4('203.0.113.0', 24); // TEST-NET-3
v4('224.0.0.0', 4); // multicast
v4('240.0.0.0', 4); // reserved + 255.255.255.255
const v6 = (net: string, prefix: number) => BLOCKED.addSubnet(net, prefix, 'ipv6');
v6('::', 128); // unspecified
v6('::1', 128);
v6('64:ff9b::', 96); // NAT64: can embed a private IPv4
v6('64:ff9b:1::', 48);
v6('100::', 64); // discard-only
v6('2001::', 32); // Teredo
v6('2001:db8::', 32); // documentation
v6('2002::', 16); // 6to4
v6('fc00::', 7); // unique local
v6('fe80::', 10); // link-local
v6('fec0::', 10); // site-local (deprecated)
v6('ff00::', 8); // multicast

/** True when the address is not a public, routable unicast address (or is not an IP at all). */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(ip);
  if (family === 0) return true;
  if (family === 4) return BLOCKED.check(ip, 'ipv4');
  // IPv4-mapped (::ffff:a.b.c.d or ::ffff:aabb:ccdd) is judged by the embedded IPv4 address.
  const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return BLOCKED.check(mapped[1], 'ipv4');
  const hex = ip.toLowerCase().match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return BLOCKED.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
  }
  return BLOCKED.check(ip, 'ipv6');
}

type Resolver = (hostname: string, options: dns.LookupAllOptions, cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => void;

/**
 * A `lookup` for http.Agent/https.Agent that refuses non-public results. It is what the socket connects
 * with, so the address validated here is the address used. Every returned record must be public.
 */
export function createSafeLookup(resolve: Resolver = dns.lookup as unknown as Resolver) {
  return (hostname: string, options: dns.LookupOptions | number | undefined, callback: (...args: any[]) => void): void => {
    const opts = (typeof options === 'object' && options ? options : {}) as dns.LookupOptions;
    resolve(hostname, { ...opts, all: true } as dns.LookupAllOptions, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses || addresses.length === 0) return callback(Object.assign(new Error('no addresses'), { code: 'ENOTFOUND' }));
      const bad = addresses.find((a) => isBlockedAddress(a.address));
      if (bad) return callback(Object.assign(new Error('blocked address'), { code: 'EBLOCKEDADDRESS' }));
      if (opts.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

const NON_PUBLIC = 'That URL points to a non-public address and cannot be fetched.';

/** Static checks that need no network: scheme, credentials, port, IP-literal host. */
export function validateUrlShape(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw ApiError.badRequest('That URL could not be parsed.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw ApiError.badRequest('Only http/https URLs are supported.');
  if (parsed.username || parsed.password) throw ApiError.badRequest('URLs with embedded credentials are not supported.');
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  if (port !== '80' && port !== '443') throw ApiError.badRequest('Only the standard web ports (80/443) are supported.');
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isBlockedAddress(host)) throw ApiError.badRequest(NON_PUBLIC);
  return parsed;
}

const MAX_REDIRECTS = 5;
const MAX_BYTES = 5 * 1024 * 1024;

export interface SafeGetOptions {
  lookup?: ReturnType<typeof createSafeLookup>;
  timeoutMs?: number;
}

/** GET a public web page as text. See the header for the guarantees. */
export async function safeGetText(url: string, options: SafeGetOptions = {}): Promise<string> {
  const lookup = options.lookup ?? createSafeLookup();
  const httpAgent = new http.Agent({ lookup: lookup as any });
  const httpsAgent = new https.Agent({ lookup: lookup as any });
  let current = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      validateUrlShape(current);
      let response;
      try {
        response = await axios.get(current, {
          timeout: options.timeoutMs ?? 15_000,
          maxContentLength: MAX_BYTES,
          maxBodyLength: MAX_BYTES,
          maxRedirects: 0,
          proxy: false,
          httpAgent,
          httpsAgent,
          responseType: 'text',
          transformResponse: (d) => d,
          validateStatus: (s) => s >= 200 && s < 400,
        });
      } catch (err) {
        const e = err as { code?: string; cause?: { code?: string } };
        if (e.code === 'EBLOCKEDADDRESS' || e.cause?.code === 'EBLOCKEDADDRESS') throw ApiError.badRequest(NON_PUBLIC);
        if (e.code === 'ENOTFOUND' || e.cause?.code === 'ENOTFOUND') throw ApiError.badRequest("That URL's host could not be resolved.");
        throw err;
      }
      if (response.status >= 300) {
        const location = response.headers.location;
        if (!location) throw ApiError.badRequest('That URL redirected without a destination.');
        current = new URL(location, current).toString();
        continue;
      }
      const type = String(response.headers['content-type'] ?? '');
      if (type && !/^(text\/|application\/(xhtml\+xml|xml|json))/i.test(type)) {
        throw ApiError.badRequest('That URL does not point to a web page we can read.');
      }
      return String(response.data);
    }
    throw ApiError.badRequest('That URL redirected too many times.');
  } finally {
    httpAgent.destroy();
    httpsAgent.destroy();
  }
}
