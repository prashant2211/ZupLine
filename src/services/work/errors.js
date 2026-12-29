/** An answer meant for the person: the status and the sentence are shown as they are. */
export class Bad extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
export const bad = (status, message, extra) => new Bad(status, message, extra);
export const missing = () => new Bad(404, 'This is not available');
export const denied = (message = 'You are not allowed to do this') => new Bad(403, message);

export const handle = (fn) => (req, res, next) =>
  Promise.resolve()
    .then(() => fn(req, res))
    .then((out) => res.headersSent || res.json(out ?? { ok: true }))
    .catch(next);

/** Request values used in queries are always plain text, never objects. */
export const str = (v, max = 100) => (typeof v === 'string' ? v.slice(0, max) : '');
export const clean = (v, max) =>
  str(v, max * 4).replace(/[\u0000-\u0009\u000B-\u001F\u202A-\u202E\u2066-\u2069]/g, '').trim().slice(0, max);
export const ids = (v, max = 500) => [...new Set((Array.isArray(v) ? v : []).filter((x) => typeof x === 'string' && x.length < 120))].slice(0, max);
export const when = (v) => {
  const d = new Date(typeof v === 'string' || typeof v === 'number' ? v : NaN);
  return Number.isNaN(+d) ? null : d;
};
export const likeSafe = (q) => q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const before = (req) => (/^\d{20}$/.test(req.query.before) ? { _id: { $lt: req.query.before } } : {});

export const answerErrors = (err, _req, res, next) =>
  err instanceof Bad ? res.status(err.status).json({ error: err.message, ...err.extra }) : next(err);
