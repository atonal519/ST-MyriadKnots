import { sha256 } from '../../src/identity.js';

// One checksum covers every logical address and every byte of the ordered
// payload, bound to this physical page. Never accept a persisted "trusted" flag.
const trusted = new WeakSet();
export const verified = ref => trusted.has(ref);
const limit = 192 * 1024;
const digest = (loc, text) => sha256([loc.namespace, loc.table, loc.key, text].join('\n'));
const valid = ok => { if (!ok) throw Error('Invalid TT branch page'); };
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function base64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192)
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

async function inflate(body) {
  valid(typeof body === 'string' && body.length <= limit);
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(body) : Uint8Array.from(atob(body), c => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader(), output = new Uint8Array(limit);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return decoder.decode(output.subarray(0, used));
      valid(used + value.length <= limit);
      output.set(value, used);
      used += value.length;
    }
  } finally { await reader.cancel(); }
}

export const bundleLimit = 8;
export const maxStored = 384 * 1024;
const requireKeys = keys => valid(keys.length > 0 && keys.length <= bundleLimit * 64 && new Set(keys).size === keys.length);

// Bind the ordered list of checksummed subpages to this file. Appending one
// V3 batch never needs to deflate earlier batches again.
export async function bundle(loc, parts) {
  valid(parts.length && parts.length <= bundleLimit);
  requireKeys(parts.flatMap(p => p.keys));
  const hash = await digest(loc, JSON.stringify(parts.map(p => p.hash)));
  return { codec: 'bundle-3', parts, hash };
}

async function verifyList(loc, page) {
  const { parts, hash } = page;
  valid(Array.isArray(parts) && parts.length && parts.length <= bundleLimit &&
    parts.every(p => p?.codec === 'gzip-2' || p?.codec === 'text-2'));
  valid(await digest(loc, JSON.stringify(parts.map(p => p.hash))) === hash);
}

export async function packPage(loc, rows) {
  valid(rows.length > 0 && rows.length <= 64);
  const keys = rows.map(([key]) => key);
  const text = JSON.stringify(rows.map(([, value]) => value));
  const bytes = encoder.encode(text);
  valid(bytes.length <= limit);
  const encode = async (codec, body) => ({ codec, keys, body,
    hash: await digest(loc, JSON.stringify([codec, keys, body])) });
  if (typeof CompressionStream === 'function' && typeof DecompressionStream === 'function' && bytes.length > 2048) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    const body = base64(new Uint8Array(await new Response(stream).arrayBuffer()));
    if (body.length < bytes.length) return encode('gzip-2', body);
  }
  return encode('text-2', text);
}

// Directory discovery verifies the encoded page without inflating every page.
export async function pageKeys(loc, page) {
  if (page?.codec === 'bundle-3') {
    await verifyList(loc, page);
    const keys = (await Promise.all(page.parts.map(part => pageKeys(loc, part)))).flat();
    requireKeys(keys);
    return keys;
  }
  const { codec, keys, body, hash } = page;
  valid(codec === 'gzip-2' || codec === 'text-2');
  valid(Array.isArray(keys) && keys.length > 0 && keys.length <= 64 && typeof body === 'string' && body.length <= limit);
  valid(await digest(loc, JSON.stringify([codec, keys, body])) === hash);
  return keys;
}

export async function unpackPage(loc, page) {
  if (page && !Object.hasOwn(page, 'codec')) {
    valid(page.table === loc.table && page.key === loc.key);
    valid(page.rows.every(([, ref]) => ref.format !== 'qqj-cow-ref-v2'));
    return page.rows; // v1 rows still require individual checksums.
  }
  if (page?.codec === 'bundle-3') {
    await verifyList(loc, page);
    const rows = (await Promise.all(page.parts.map(part => unpackPage(loc, part)))).flat();
    requireKeys(rows.map(([id]) => id));
    return rows;
  }
  const keys = await pageKeys(loc, page);
  const values = JSON.parse(page.codec === 'text-2' ? page.body : await inflate(page.body));
  valid(Array.isArray(values) && values.length === keys.length);
  return values.map((ref, i) => {
    valid(ref && typeof ref === 'object');
    if (ref.format === 'qqj-cow-ref-v2') trusted.add(ref);
    return [keys[i], ref];
  });
}

// The writer keeps the exact input rows hot after the page has been stored.
export function rememberWritten(rows) {
  for (const [, ref] of rows) if (ref.format === 'qqj-cow-ref-v2') trusted.add(ref);
}
