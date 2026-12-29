import http from 'http';
import { env } from '../../config/env.js';

/**
 * Phones reach LiveKit through this server under /ws/meet, so nginx needs no new rule. Only the
 * signalling passes here. Sound and video go to LiveKit directly.
 */
export const MEET_PATH = '/ws/meet';
const target = new URL(env.meet.host);
const isMeet = (url) => url === MEET_PATH || url.startsWith(`${MEET_PATH}/`) || url.startsWith(`${MEET_PATH}?`);

const forward = (req) => ({
  host: target.hostname,
  port: target.port || 80,
  method: req.method,
  path: req.url.slice(MEET_PATH.length) || '/',
  headers: { ...req.headers, host: target.host },
});

/** Only what the LiveKit app library asks for. Its management API stays closed to the internet. */
const allowed = (req) => /^\/rtc(\/|\?|$)/.test(req.url.slice(MEET_PATH.length));

export function meetHttp(req, res, next) {
  if (!isMeet(req.originalUrl)) return next();
  req.url = req.originalUrl;
  if (!allowed(req) || req.method !== 'GET') return res.status(404).end();
  const up = http.request(forward(req), (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => res.headersSent || res.status(502).end());
  up.end();
}

/** Takes upgrades for meetings and leaves all others to the chat gateway as before. */
export function attachMeetProxy(server) {
  const others = server.listeners('upgrade');
  server.removeAllListeners('upgrade');
  server.on('upgrade', (req, socket, head) => {
    if (!isMeet(req.url)) return others.forEach((fn) => fn.call(server, req, socket, head));
    socket.on('error', () => socket.destroy());
    if (!allowed(req)) return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    const up = http.request(forward(req));
    up.on('upgrade', (res, upstream, first) => {
      const lines = [`HTTP/1.1 101 ${res.statusMessage}`];
      for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (first.length) socket.write(first);
      if (head.length) upstream.write(head);
      for (const s of [socket, upstream]) s.setNoDelay(true);
      upstream.pipe(socket).pipe(upstream);
      upstream.on('error', () => socket.destroy());
      upstream.on('close', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
    });
    up.on('response', (res) => {
      socket.write(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\nConnection: close\r\n\r\n`);
      res.pipe(socket);
    });
    up.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'));
    up.end();
  });
}
