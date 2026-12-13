import { compress as zstdCompress, decompress as zstdDecompress } from '@mongodb-js/zstd';
import zlib from 'zlib';
import { promisify } from 'util';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/**
 * Delta payloads + zstd compression for WS / API bodies.
 */
export function applyDelta(base, delta) {
  if (!delta || typeof delta !== 'object') return base;
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(delta)) {
    if (v === null) delete out[k];
    else if (typeof v === 'object' && !Array.isArray(v) && typeof out[k] === 'object') {
      out[k] = applyDelta(out[k], v);
    } else out[k] = v;
  }
  return out;
}

export function computeDelta(prev, next) {
  if (!prev) return next;
  const delta = {};
  const keys = new Set([...Object.keys(prev), ...Object.keys(next || {})]);
  for (const k of keys) {
    if (!(k in (next || {}))) delta[k] = null;
    else if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) delta[k] = next[k];
  }
  return delta;
}

export async function compressZstd(buf) {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.from(await zstdCompress(input));
}

export async function decompressZstd(buf) {
  return Buffer.from(await zstdDecompress(buf));
}

export async function compressAuto(buf, { prefer = 'zstd' } = {}) {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (prefer === 'zstd') {
    try {
      return { encoding: 'zstd', data: await compressZstd(input) };
    } catch {
      /* fallthrough */
    }
  }
  return { encoding: 'gzip', data: await gzip(input) };
}

export async function decompressAuto(buf, encoding) {
  if (encoding === 'zstd') return decompressZstd(buf);
  if (encoding === 'gzip') return gunzip(buf);
  return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
}
