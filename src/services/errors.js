import Layer from 'express/lib/router/layer.js';

const BUSY = [503, 'ZupLine is busy right now. Please try again in a moment'];
const UNKNOWN = [500, 'Something went wrong. Please try again'];
const UNREADABLE = [400, 'This request could not be read. Please try again'];

const isDatabase = (err) => /^(Mongo|Mongoose|Bulk)/.test(err?.name || '') || /buffering timed out|\bECONN(RESET|REFUSED)\b/.test(err?.message || '');

/** The status and the sentence a person may see. Library and database texts never get through. */
export function describe(err, fallback = UNKNOWN) {
  if (err?.code === 11000) return [409, 'This was already saved. Refresh and try again'];
  if (err?.name === 'VersionError' || err?.name === 'DocumentNotFoundError') return [409, 'This was changed at the same time by someone else. Please try again'];
  if (err?.name === 'ValidationError' || err?.name === 'CastError') return [400, 'Some details are not valid. Check them and try again'];
  if (isDatabase(err)) return BUSY;
  if (err?.name === 'MulterError') return err.code === 'LIMIT_FILE_SIZE' ? [413, 'This file is too large'] : [400, 'This file could not be read'];
  if (err?.type === 'entity.too.large') return [413, 'This is too large to send'];
  // Made by Express and its parts, not by us.
  if (err instanceof URIError || err?.expose !== undefined) return err.status === 404 ? [404, 'Not found'] : UNREADABLE;
  // Our own errors carry a status, and their sentence is written for people.
  if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 && !err.$metadata && err.message) return [err.status, err.message];
  return fallback;
}

/** Answers with a clean sentence. The full error only goes to the server log. */
export function fail(res, err, status, text) {
  const [code, error] = describe(err, status ? [status, text] : undefined);
  if (code >= 500 || !err?.status) console.error('[error]', res.req?.method, res.req?.path, err);
  if (!res.headersSent) return res.status(code).json({ error, ...(err?.extra || {}) });
  if (!res.writableEnded) res.destroy();
  return undefined;
}

const hasOperator = (v) => v !== null && typeof v === 'object' && Object.entries(v).some(([k, x]) => k.startsWith('$') || hasOperator(x));

/** No request needs a name that starts with $. In a database query it would match other people's data. */
export function noOperators(req, res, next) {
  if (hasOperator(req.body) || hasOperator(req.query)) return res.status(400).json({ error: UNREADABLE[1] });
  return next();
}

export const lastResort = (err, _req, res, _next) => {
  fail(res, err);
};

// Express 4 does not notice when an async route fails: the phone would wait for an answer forever.
Layer.prototype.handle_request = function handleRequest(req, res, next) {
  const fn = this.handle;
  if (fn.length > 3) return next();
  try {
    const out = fn(req, res, next);
    if (typeof out?.catch === 'function') out.catch((err) => next(err || new Error('Rejected')));
  } catch (err) {
    next(err);
  }
  return undefined;
};
