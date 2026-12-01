import { createServer } from 'node:http';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createIndex, rpc } from './chain.mjs';
import { networks } from '../src/lib/kotia.mjs';

const network = process.env.KOTIA_NETWORK || 'main';
const origin = process.env.PUBLIC_ORIGIN || 'http://127.0.0.1:4321';
const localOrigin = 'http://127.0.0.1:4321';
const enableSend = process.env.ENABLE_SEND === '1';
const storage = process.env.WEB_DATA || './.wallet-data';
if (!Object.hasOwn(networks, network)) throw new Error('Unsupported Kotia network');
await mkdir(storage, { recursive: true, mode: 0o700 });
const chain = new DatabaseSync(`${storage}/chain-${network}.db`);
chain.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
const index = createIndex(chain, network);
const files = new Map([
  ['/', { body: await readFile('dist/index.html'), type: 'text/html; charset=utf-8' }],
  ['/kotia-logo.webp', { body: await readFile('dist/kotia-logo.webp'), type: 'image/webp' }],
  ['/theme-init.js', { body: await readFile('dist/theme-init.js'), type: 'text/javascript; charset=utf-8' }],
]);
const mime = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };
for (const file of await readdir('dist/_astro')) {
  const type = mime[file.split('.').at(-1)];
  if (type) files.set(`/_astro/${file}`, { body: await readFile(`dist/_astro/${file}`), type });
}

class RequestError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

const limited = new Map();
function rate(key, maximum) {
  const now = Date.now();
  const bucket = limited.get(key);
  if (bucket && bucket.reset > now) {
    if (++bucket.hits > maximum) throw new RequestError(429, 'rate');
  } else {
    if (limited.size >= 30000) throw new RequestError(429, 'rate');
    limited.set(key, { hits: 1, reset: now + 60000 });
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of limited) if (bucket.reset <= now) limited.delete(key);
}, 60000).unref();

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, 'invalid');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 32000) {
      req.resume();
      throw new RequestError(413, 'invalid');
    }
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Invalid JSON. */ }
  throw new RequestError(400, 'invalid');
}

function sendJson(res, data, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const api = createServer({ requestTimeout: 20000, headersTimeout: 10000, maxHeaderSize: 8192 }, async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  try {
    const path = new URL(req.url, localOrigin).pathname;
    if (!path.startsWith('/api/')) {
      const file = files.get(path);
      if (!file || !['HEAD', 'GET'].includes(req.method)) throw new RequestError(404, 'invalid');
      res.writeHead(200, {
        'Content-Type': file.type, 'Content-Length': file.body.length,
        'Cache-Control': path.startsWith('/_astro/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      });
      return res.end(req.method === 'HEAD' ? undefined : file.body);
    }
    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
    rate(`api:${ip}`, 180);
    if (req.method === 'GET' && path === '/api/status') return sendJson(res, { ...index.status(), enableSend });
    if (req.method !== 'POST' || ![origin, localOrigin].includes(req.headers.origin)) throw new RequestError(403, 'invalid');
    if (!['/api/wallet', '/api/broadcast'].includes(path)) throw new RequestError(404, 'invalid');
    const { keyHash, hex } = await body(req);
    if (typeof keyHash !== 'string' || !/^[a-f0-9]{40}$/.test(keyHash)) throw new RequestError(400, 'invalid');
    if (path === '/api/wallet') return sendJson(res, index.wallet(keyHash));
    if (!enableSend || !index.status().ready) throw new RequestError(503, 'wait');
    rate(`broadcast:${ip}`, 9);
    if (typeof hex !== 'string' || hex.length > 30000 || !/^(?:[a-f0-9]{2}){20,}$/.test(hex)) throw new RequestError(400, 'invalid');
    try {
      const raw = await rpc('decoderawtransaction', [hex]);
      const snapshot = index.wallet(keyHash);
      const eligible = new Set(snapshot.inputs.map(coin => `${coin.txid}:${coin.vout}`));
      if (!snapshot.index.ready || !raw.vin.length || raw.vin.some(coin => !eligible.has(`${coin.txid}:${coin.vout}`))) {
        throw new RequestError(409, 'spent');
      }
      return sendJson(res, { txid: await rpc('sendrawtransaction', [hex]) });
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(409, 'rejected');
    }
  } catch (error) {
    if (!error.status) console.error('Wallet request:', error.message);
    if (!res.headersSent) sendJson(res, { error: error.status ? error.message : 'unavailable' }, error.status || 500);
  }
});
api.listen(Number(process.env.PORT || 4321), '0.0.0.0');
