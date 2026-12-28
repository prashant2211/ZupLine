/**
 * Asks each TURN server for a real relay address, the way a phone does.
 *   npm run check-turn            uses the servers this backend gives to phones
 *   npm run check-turn -- <host>  same login, but against another host or IP
 */
import crypto from 'crypto';
import dgram from 'dgram';
import net from 'net';
import tls from 'tls';
import '../config/env.js';
import { iceServers } from '../services/calls/ice.js';

const MAGIC = 0x2112a442;
const attr = (type, value) => {
  const pad = (4 - (value.length % 4)) % 4;
  const head = Buffer.alloc(4);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(value.length, 2);
  return Buffer.concat([head, value, Buffer.alloc(pad)]);
};

function allocate({ username, credential, realm, nonce } = {}) {
  const attrs = [attr(0x0019, Buffer.from([17, 0, 0, 0]))];
  if (realm) {
    attrs.push(attr(0x0006, Buffer.from(username)), attr(0x0014, realm), attr(0x0015, nonce));
  }
  let body = Buffer.concat(attrs);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(0x0003, 0);
  head.writeUInt16BE(body.length + (realm ? 24 : 0), 2);
  head.writeUInt32BE(MAGIC, 4);
  crypto.randomBytes(12).copy(head, 8);
  if (realm) {
    const key = crypto.createHash('md5').update(`${username}:${realm}:${credential}`).digest();
    const mac = crypto.createHmac('sha1', key).update(Buffer.concat([head, body])).digest();
    body = Buffer.concat([body, attr(0x0008, mac)]);
  }
  return Buffer.concat([head, body]);
}

function parse(msg) {
  const attrs = new Map();
  const end = 20 + msg.readUInt16BE(2);
  for (let i = 20; i + 4 <= end; ) {
    const len = msg.readUInt16BE(i + 2);
    attrs.set(msg.readUInt16BE(i), msg.subarray(i + 4, i + 4 + len));
    i += 4 + len + ((4 - (len % 4)) % 4);
  }
  return { type: msg.readUInt16BE(0), attrs };
}

function relayAddress(v) {
  const port = v.readUInt16BE(2) ^ (MAGIC >>> 16);
  const ip = (v.readUInt32BE(4) ^ MAGIC) >>> 0;
  return `${[24, 16, 8, 0].map((s) => (ip >>> s) & 255).join('.')}:${port}`;
}

function check(url, { username, credential }) {
  const [, scheme, host, port, query] = /^(turns?):([^:?]+)(?::(\d+))?(?:\?(.*))?$/.exec(url) || [];
  const secure = scheme === 'turns';
  const tcp = secure || /transport=tcp/.test(query || '');
  const p = Number(port || (secure ? 5349 : 3478));
  return new Promise((resolve) => {
    let send;
    let close;
    const done = (text) => {
      clearTimeout(timer);
      close?.();
      resolve(text);
    };
    const timer = setTimeout(() => done('FAILED no answer'), 6000);
    let asked = false;
    const onMessage = (msg) => {
      const { type, attrs } = parse(msg);
      if (type === 0x0103) return done(`OK relay ${relayAddress(attrs.get(0x0016))}`);
      const err = attrs.get(0x0009);
      const code = err ? err[2] * 100 + err[3] : 0;
      if (code === 401 && !asked) {
        asked = true;
        return send(allocate({ username, credential, realm: attrs.get(0x0014), nonce: attrs.get(0x0015) }));
      }
      return done(`FAILED ${code} ${err ? err.subarray(4).toString() : ''}`);
    };
    const onError = (e) => done(`FAILED ${e.code || e.message}`);
    if (tcp) {
      const open = () => send(allocate());
      const sock = secure ? tls.connect({ host, port: p, servername: host }, open) : net.connect({ host, port: p }, open);
      send = (b) => sock.write(b);
      close = () => sock.destroy();
      sock.on('data', onMessage).on('error', onError);
    } else {
      const sock = dgram.createSocket('udp4');
      send = (b) => sock.send(b, p, host, (e) => e && onError(e));
      close = () => sock.close();
      sock.on('message', onMessage).on('error', onError);
      send(allocate());
    }
  });
}

const other = process.argv[2];
let bad = 0;
let tried = 0;
for (const s of iceServers()) {
  for (const url of [].concat(s.urls).filter((u) => u.startsWith('turn'))) {
    const target = other ? url.replace(/^(turns?:)[^:?]+/, `$1${other}`) : url;
    const result = await check(target, s);
    tried += 1;
    if (!result.startsWith('OK')) bad += 1;
    console.log(target.padEnd(52), result);
  }
}
if (!tried) console.log('No TURN server is set up');
process.exit(bad || !tried ? 1 : 0);
