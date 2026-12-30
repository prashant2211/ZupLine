import crypto from 'crypto';
import { Delivery } from '../../models/Platform.js';
import { newId } from '../social/posts.js';
import { countUse, seal, unseal } from './core.js';
import { checkUrl, request } from './net.js';

/**
 * Sends events to the servers of apps. Each event is kept until it arrived: tried at once, then
 * later and later for about a day. Events for one address go one after another in small groups,
 * so a slow server only holds up itself.
 */
const WAITS = [10, 60, 300, 1800, 7200, 21_600, 43_200].map((s) => s * 1000);
const PER_URL = 5;
const busy = new Map(); // url -> requests under way

const hmac = (secret, value) => crypto.createHmac('sha256', secret).update(value).digest('hex');

/** The signature of WhatsApp, Instagram and Facebook events. */
export const graphHeaders = (secret, body) => ({ 'X-Hub-Signature-256': `sha256=${hmac(secret, body)}` });

/** Signed like Slack, under our name and theirs. Made when it is sent, because it holds the time. */
export function workHeaders(secret, body) {
  const at = String(Math.floor(Date.now() / 1000));
  const sign = `v0=${hmac(secret, `v0:${at}:${body}`)}`;
  return { 'X-ZupLine-Request-Timestamp': at, 'X-ZupLine-Signature': sign, 'X-Slack-Request-Timestamp': at, 'X-Slack-Signature': sign };
}

export async function send(app, { product, event, url, body, type = 'application/json', secretHeader }) {
  if (!url) return;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const row = await Delivery.create({
    _id: newId(), appId: app._id, product, event, url, body: seal(text),
    headers: { type, ...(app.secret ? { sign: app.secret } : {}), ...(secretHeader ? { token: seal(secretHeader) } : {}) }, nextAt: new Date(),
  });
  countUse(app._id, 'events');
  void attempt(row.toObject());
}

const quietly = (p) => p.catch((err) => console.error('[hooks]', err.message));

async function attempt(row) {
  if ((busy.get(row.url) || 0) >= PER_URL) return;
  // Taking it moves the next try away, so two loops never send the same event at once.
  const mine = await Delivery.updateOne({ _id: row._id, state: 'waiting', nextAt: { $lte: new Date() } }, { $set: { nextAt: new Date(Date.now() + 60_000) }, $inc: { tries: 1 } }).catch(() => null);
  if (!mine?.modifiedCount) return;
  busy.set(row.url, (busy.get(row.url) || 0) + 1);
  const began = Date.now();
  let code = 0;
  let error = '';
  try {
    const body = unseal(row.body).toString('utf8');
    const secret = row.headers.sign ? unseal(row.headers.sign).toString('utf8') : '';
    const headers = {
      'Content-Type': row.headers.type, 'X-ZupLine-Delivery': row._id,
      ...(secret ? (row.product === 'work' ? workHeaders(secret, body) : graphHeaders(secret, body)) : {}),
      ...(row.headers.token ? { 'X-Telegram-Bot-Api-Secret-Token': unseal(row.headers.token).toString('utf8'), 'X-ZupLine-Bot-Secret': unseal(row.headers.token).toString('utf8') } : {}),
      ...(row.tries ? { 'X-ZupLine-Retry-Num': String(row.tries), 'X-Slack-Retry-Num': String(row.tries) } : {}),
    };
    code = (await request(row.url, { method: 'POST', headers, body })).status;
    if (code < 200 || code > 299) error = `Your server answered with ${code}`;
  } catch (err) {
    error = err.message;
  }
  const left = busy.get(row.url) - 1;
  if (left) busy.set(row.url, left);
  else busy.delete(row.url);
  const ms = Date.now() - began;
  if (!error) return void (await quietly(Delivery.updateOne({ _id: row._id }, { $set: { state: 'sent', code, ms, error: '' }, $unset: { body: 1, headers: 1 } })));
  const wait = WAITS[row.tries];
  await quietly(Delivery.updateOne({ _id: row._id }, wait ? { $set: { code, ms, error, nextAt: new Date(Date.now() + wait) } } : { $set: { state: 'failed', code, ms, error }, $unset: { body: 1, headers: 1 } }));
}

export function startHooks() {
  const tick = async () => {
    const full = [...busy].filter(([, n]) => n >= PER_URL).map(([url]) => url);
    const rows = await Delivery.find({ state: 'waiting', nextAt: { $lte: new Date() }, ...(full.length ? { url: { $nin: full } } : {}) }).sort({ nextAt: 1 }).limit(100).lean();
    for (const row of rows) void attempt(row);
  };
  setInterval(() => void quietly(tick()), 2000).unref();
}

/** Asks an address to prove that it belongs to the developer, before anything is sent to it. */
export async function verifyGraphUrl(url, token) {
  const ok = checkUrl(url);
  if (ok.error) return ok.error;
  const challenge = String(crypto.randomInt(1e8, 1e9));
  const at = new URL(ok.url);
  for (const [k, v] of [['hub.mode', 'subscribe'], ['hub.challenge', challenge], ['hub.verify_token', token]]) at.searchParams.set(k, v);
  try {
    const res = await request(at.href);
    if (res.status !== 200) return `Your server answered with ${res.status}. It must answer with 200 and the challenge`;
    return res.body.toString('utf8').trim() === challenge ? '' : 'Your server did not send back hub.challenge. Check the verify token';
  } catch (err) {
    return err.message;
  }
}

export async function verifyWorkUrl(app, url) {
  const ok = checkUrl(url);
  if (ok.error) return ok.error;
  const challenge = crypto.randomBytes(24).toString('hex');
  const body = JSON.stringify({ type: 'url_verification', challenge, token: app._id });
  try {
    const res = await request(ok.url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...workHeaders(unseal(app.secret).toString('utf8'), body) } });
    if (res.status !== 200) return `Your server answered with ${res.status}. It must answer with 200 and the challenge`;
    return res.body.toString('utf8').includes(challenge) ? '' : 'Your server did not send back the challenge';
  } catch (err) {
    return err.message;
  }
}
