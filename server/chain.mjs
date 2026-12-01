import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { networks, hash160, parseAmount } from '../src/lib/kotia.mjs';

const digest = data => createHash('sha256').update(data).digest();
const displayHash = data => Buffer.from(data).reverse().toString('hex');
const pending = () => new Error('RPC Kotia non disponibile');

let authHeader;
async function rpcAuth() {
  if (authHeader) return authHeader;
  const user = process.env.RPC_USER;
  if (user) {
    const password = process.env.RPC_PASSWORD
      || (process.env.RPC_PASSWORD_FILE ? (await readFile(process.env.RPC_PASSWORD_FILE, 'utf8')).trim() : '');
    if (!password) throw pending();
    authHeader = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    return authHeader;
  }
  const cookie = (await readFile(process.env.RPC_COOKIE || '/rpc/.cookie', 'utf8')).trim();
  authHeader = `Basic ${Buffer.from(cookie).toString('base64')}`;
  return authHeader;
}

export async function rpcBatch(calls) {
  const response = await fetch(process.env.RPC_URL || 'http://127.0.0.1:46173', {
    method: 'POST',
    headers: { authorization: await rpcAuth(), 'content-type': 'application/json' },
    body: JSON.stringify(calls.map(([method, params = []], id) => ({ method, params, id }))),
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok) throw pending();
  const results = await response.json();
  if (!Array.isArray(results) || results.length !== calls.length) throw pending();
  const byId = new Map(results.map(entry => [entry.id, entry]));
  return calls.map((_, id) => {
    const entry = byId.get(id);
    if (!entry || entry.error) throw pending();
    return entry.result;
  });
}

export async function rpc(method, params) {
  return (await rpcBatch([[method, params]]))[0];
}

function readBlock(hex) {
  const buffer = Buffer.from(hex, 'hex');
  let cursor = 80;
  const read = size => {
    const start = cursor;
    cursor += size;
    if (cursor > buffer.length) throw new Error('Blocco Kotia incompleto');
    return buffer.subarray(start, cursor);
  };
  const uint = () => read(4).readUInt32LE();
  const compact = () => {
    const value = read(1)[0];
    if (value < 253) return value;
    if (value === 253) return read(2).readUInt16LE();
    if (value === 254) return uint();
    throw new Error('CompactSize non supportato');
  };
  const transactions = [];
  const count = compact();
  for (let t = 0; t < count; t++) {
    const start = cursor;
    read(8); // nVersion and Kotia's nTime
    const inputs = [];
    const inputCount = compact();
    for (let i = 0; i < inputCount; i++) {
      inputs.push({ txid: displayHash(read(32)), number: uint() });
      read(compact());
      read(4);
    }
    const outputs = [];
    const outputCount = compact();
    let stake = false;
    for (let i = 0; i < outputCount; i++) {
      const value = read(8).readBigInt64LE();
      const script = read(compact());
      if (i === 0) stake = outputCount > 1 && value === 0n && !script.length;
      if (value <= 0n) continue;
      const scriptHex = script.toString('hex');
      const p2pkh = /^76a914([0-9a-f]{40})88ac$/.exec(scriptHex);
      let keyHash = p2pkh?.[1];
      if (!keyHash && ((script.length === 35 && script[0] === 33) || (script.length === 67 && script[0] === 65)) && script.at(-1) === 172) {
        keyHash = Buffer.from(hash160(script.subarray(1, -1))).toString('hex');
      }
      if (keyHash) outputs.push({ number: i, value, script: scriptHex, keyHash });
    }
    read(4);
    const coinbase = inputs.length === 1 && inputs[0].number === 0xffffffff && /^0{64}$/.test(inputs[0].txid);
    transactions.push({
      txid: displayHash(digest(digest(buffer.subarray(start, cursor)))),
      inputs: coinbase ? [] : inputs, outputs, reward: coinbase || stake,
    });
  }
  read(compact()); // PoS block signature
  if (cursor !== buffer.length) throw new Error('Lunghezza blocco Kotia non valida');
  return { prev: displayHash(buffer.subarray(4, 36)), time: buffer.readUInt32LE(68), transactions };
}

export function createIndex(db, network) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS blocks (height INTEGER PRIMARY KEY, hash TEXT NOT NULL, time INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS outputs (
      txid TEXT NOT NULL, number INTEGER NOT NULL, key_hash TEXT NOT NULL, value INTEGER NOT NULL,
      script TEXT NOT NULL, height INTEGER NOT NULL, matures INTEGER NOT NULL,
      spent_height INTEGER, spent_txid TEXT, PRIMARY KEY (txid, number)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS output_origin ON outputs(height);
    CREATE INDEX IF NOT EXISTS output_spend ON outputs(spent_height) WHERE spent_height IS NOT NULL;
    CREATE INDEX IF NOT EXISTS output_wallet ON outputs(key_hash, height);
    CREATE INDEX IF NOT EXISTS output_wallet_spend ON outputs(key_hash, spent_height) WHERE spent_height IS NOT NULL;
  `);
  const latest = db.prepare('SELECT * FROM blocks ORDER BY height DESC LIMIT 1');
  const saveBlock = db.prepare('INSERT INTO blocks VALUES (?, ?, ?)');
  const saveOutput = db.prepare('INSERT INTO outputs VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)');
  const spend = db.prepare('UPDATE outputs SET spent_height = ?, spent_txid = ? WHERE txid = ? AND number = ? AND spent_height IS NULL');
  const orphanSpends = db.prepare('UPDATE outputs SET spent_height = NULL, spent_txid = NULL WHERE spent_height = ?');
  const orphanOutputs = db.prepare('DELETE FROM outputs WHERE height = ?');
  const orphanBlock = db.prepare('DELETE FROM blocks WHERE height = ?');
  const balance = db.prepare(`SELECT
    CAST(COALESCE(SUM(CASE WHEN matures <= ? THEN value END), 0) AS TEXT) AS available,
    CAST(COALESCE(SUM(CASE WHEN matures > ? THEN value END), 0) AS TEXT) AS immature
    FROM outputs WHERE key_hash = ? AND spent_height IS NULL`);
  const inputs = db.prepare(`SELECT txid, number AS vout, CAST(value AS TEXT) AS value, script
    FROM outputs WHERE key_hash = ? AND spent_height IS NULL AND matures <= ?
    ORDER BY outputs.value DESC, txid, number LIMIT 80`);
  const history = db.prepare(`WITH affected AS (
      SELECT height, txid, value FROM outputs WHERE key_hash = ?
      UNION ALL SELECT spent_height, spent_txid, -value FROM outputs WHERE key_hash = ? AND spent_height IS NOT NULL
    ), movements AS (
      SELECT height, txid, CAST(SUM(value) AS TEXT) AS value FROM affected GROUP BY height, txid
      ORDER BY height DESC, txid LIMIT 50
    ) SELECT height, txid, value, time FROM movements JOIN blocks USING (height) ORDER BY height DESC, txid`);

  const atomic = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { fn(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };

  let observed = null;
  let nextErrorLog = 0;
  const genesis = network === 'main'
    ? '000008e4586479cd9dc5832b262414a60f152381e371cf7940ffe9f5aa4b80a0' : null;

  async function indexLoop() {
    let delay = 2000;
    try {
      const [tip, net] = await rpcBatch([['getblockchaininfo'], ['getnetworkinfo']]);
      if (tip.chain !== network || tip.pruned) throw new Error('Rete Kotia o modalità pruning incompatibile');
      observed = { blocks: tip.blocks, headers: tip.headers, peers: net.connections, feeRate: parseAmount(Number(net.relayfee).toFixed(8)).toString(), time: Date.now() };
      let last = latest.get();
      if (last && (last.height > tip.blocks || await rpc('getblockhash', [last.height]) !== last.hash)) {
        observed = null;
        atomic(() => {
          orphanSpends.run(last.height);
          orphanOutputs.run(last.height);
          orphanBlock.run(last.height);
        });
        delay = 10;
      } else if ((last?.height ?? -1) < tip.blocks) {
        const start = (last?.height ?? -1) + 1;
        const hashes = await rpcBatch(Array.from({ length: Math.min(64, tip.blocks - start + 1) }, (_, i) => ['getblockhash', [start + i]]));
        if (start === 0 && genesis && hashes[0] !== genesis) throw new Error('Genesis Kotia inatteso');
        const raw = await rpcBatch(hashes.map(hash => ['getblock', [hash, false]]));
        const blocks = raw.map(readBlock);
        atomic(() => {
          blocks.forEach(({ prev, time, transactions }, i) => {
            const height = start + i;
            if (height && prev !== last.hash) throw new Error('Catena cambiata durante l’indicizzazione');
            saveBlock.run(height, hashes[i], time);
            if (height) for (const tx of transactions) {
              for (const input of tx.inputs) spend.run(height, tx.txid, input.txid, input.number);
              for (const { number, value, script, keyHash } of tx.outputs) {
                saveOutput.run(tx.txid, number, keyHash, value, script, height, height + (tx.reward ? networks[network].maturity : 0));
              }
            }
            last = { hash: hashes[i] };
          });
        });
        delay = 15;
      }
    } catch (error) {
      observed = null;
      if (Date.now() > nextErrorLog) {
        console.error('Indice Kotia:', error.message);
        nextErrorLog = Date.now() + 30000;
      }
    }
    setTimeout(indexLoop, delay).unref();
  }
  void indexLoop();

  function status() {
    const tip = latest.get();
    const indexed = tip?.height ?? -1;
    const live = observed && Date.now() - observed.time < 30000 ? observed : null;
    const recent = network === 'regtest' || (tip && Date.now() / 1000 - tip.time < 24 * 3600);
    const ready = Boolean(live && recent && indexed >= 0 && indexed === live.blocks &&
      live.blocks === live.headers && (network === 'regtest' || live.peers > 0));
    return { network, indexed, online: Boolean(live), ready, ...live };
  }

  return {
    status,
    wallet(keyHash) {
      const index = status();
      const next = index.indexed + 1;
      return { index, ...balance.get(next, next, keyHash), inputs: index.ready ? inputs.all(keyHash, next) : [],
        history: history.all(keyHash, keyHash) };
    },
  };
}
