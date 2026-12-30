import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

/**
 * Requests to addresses that developers type in. They may only reach the public internet: an
 * address that leads to this server or its network is refused, also when a name changes later.
 */
const LOCAL_OK = process.env.PLATFORM_LOCAL_HOOKS === 'true'; // only for tests on a laptop

const blocked = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, n, 'ipv4');
const PUBLIC6 = new net.BlockList();
PUBLIC6.addSubnet('2000::', 3, 'ipv6');
for (const [a, n] of [['2001:db8::', 32], ['2002::', 16], ['2001::', 32]]) blocked.addSubnet(a, n, 'ipv6');

const isPublic = (ip) => (net.isIPv4(ip) ? !blocked.check(ip, 'ipv4') : PUBLIC6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6'));

function lookup(host, opts, done) {
  dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return done(err);
    if (!LOCAL_OK && !list.every((a) => isPublic(a.address))) return done(new Error('This address is not on the public internet'));
    return opts.all ? done(null, list) : done(null, list[0].address, list[0].family);
  });
}

/** The address as a URL, or a sentence that says what is wrong with it. */
export function checkUrl(value) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    return { error: 'Enter a full address that starts with https://' };
  }
  if (LOCAL_OK && ['http:', 'https:'].includes(u.protocol)) return { url: u.href };
  if (u.protocol !== 'https:') return { error: 'The address must start with https://' };
  if (u.username || u.password) return { error: 'The address may not contain a user name or password' };
  if (!['', '443', '8443'].includes(u.port)) return { error: 'Use port 443 or 8443' };
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) ? !isPublic(host) : !host.includes('.') || /\.(local|internal|localhost)$/i.test(host)) return { error: 'This address is not on the public internet' };
  return { url: u.href };
}

/** Never follows a redirect. `max` is the most that is read of the answer. */
export function request(url, { method = 'GET', headers = {}, body, timeout = 10_000, max = 64 * 1024 } = {}) {
  const ok = checkUrl(url);
  if (ok.error) return Promise.reject(new Error(ok.error));
  return new Promise((resolve, reject) => {
    const lib = ok.url.startsWith('https:') ? https : http;
    const req = lib.request(ok.url, { method, lookup, headers: { 'User-Agent': 'ZupLine-Platform/1.0', ...headers, ...(body !== undefined ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, (res) => {
      const parts = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > max) return req.destroy(new Error('The answer is too large'));
        parts.push(c);
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) });
      });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error(`No answer within ${timeout / 1000} seconds`)), timeout);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(body);
  });
}

/** Downloads a file for an app. Follows up to three redirects and checks each one. */
export async function fetchFile(url, max) {
  let at = url;
  for (let i = 0; i < 4; i++) {
    const res = await request(at, { timeout: 60_000, max });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      at = new URL(res.headers.location, at).href;
      continue;
    }
    if (res.status !== 200) throw new Error(`The file address answered with ${res.status}`);
    return { data: res.body, mime: String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase() };
  }
  throw new Error('Too many redirects');
}
