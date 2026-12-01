import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { base58check, base32nopad } from '@scure/base';

const base58 = base58check(sha256);
const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const standard = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const generators = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];
export const networks = {
  main: { prefix: 'kotia', pub: 46, script: 45, maturity: 20 },
  regtest: { prefix: 'kotreg', pub: 66, script: 65, maturity: 10 },
};

function checksum(prefix, values) {
  let state = 1n;
  for (const value of [...Array.from(prefix, char => char.charCodeAt(0) & 31), 0, ...values]) {
    const high = state >> 35n;
    state = ((state & 0x07ffffffffn) << 5n) ^ BigInt(value);
    generators.forEach((g, i) => { if ((high >> BigInt(i)) & 1n) state ^= g; });
  }
  return state ^ 1n;
}

export function cashAddress(hash, script, network) {
  const { prefix } = networks[network];
  const data = Array.from(base32nopad.encode(concatBytes(Uint8Array.of(script ? 8 : 0), hash)), char => alphabet[standard.indexOf(char)]).join('');
  const sum = checksum(prefix, [...Array.from(data, char => alphabet.indexOf(char)), ...Array(8).fill(0)]);
  const tail = Array.from({ length: 8 }, (_, i) => alphabet[Number((sum >> BigInt(35 - i * 5)) & 31n)]).join('');
  return `${prefix}:${data}${tail}`;
}

export function legacyAddress(hash, script, network) {
  const params = networks[network];
  return base58.encode(concatBytes(Uint8Array.of(script ? params.script : params.pub), hash));
}

export function parseAddress(text, network) {
  const params = networks[network];
  const address = text.trim();
  if (address.length > 70 || !address.length) throw new Error('Indirizzo Kotia non valido.');
  try {
    const decoded = base58.decode(address);
    if (decoded.length === 21 && [params.pub, params.script].includes(decoded[0])) {
      return { hash: decoded.slice(1), script: decoded[0] === params.script };
    }
  } catch { /* Try CashAddr. */ }
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) throw new Error('Indirizzo Kotia non valido.');
  const parts = address.toLowerCase().split(':');
  const [prefix, data] = parts.length === 1 ? [params.prefix, parts[0]] : parts;
  if (parts.length > 2 || prefix !== params.prefix || !data || data.length !== 42) throw new Error('Indirizzo Kotia non valido.');
  const values = Array.from(data, char => alphabet.indexOf(char));
  if (values.includes(-1) || checksum(prefix, values) !== 0n) throw new Error('Checksum indirizzo non valido.');
  const decoded = base32nopad.decode(values.slice(0, -8).map(value => standard[value]).join(''));
  if (decoded.length !== 21 || ![0, 8].includes(decoded[0])) throw new Error('Formato indirizzo non supportato.');
  return { hash: decoded.slice(1), script: decoded[0] === 8 };
}

export const hash160 = data => ripemd160(sha256(data));
const hash256 = data => sha256(sha256(data));

export function outputScript({ hash, script }) {
  return script ? concatBytes(hexToBytes('a914'), hash, hexToBytes('87'))
    : concatBytes(hexToBytes('76a914'), hash, hexToBytes('88ac'));
}

function integer(value, bytes) {
  const buffer = new Uint8Array(bytes);
  const view = new DataView(buffer.buffer);
  if (bytes === 8) view.setBigUint64(0, BigInt(value), true);
  else if (bytes === 4) view.setUint32(0, value, true);
  else if (bytes === 2) view.setUint16(0, value, true);
  else view.setUint8(0, value);
  return buffer;
}

const compact = value => value < 253 ? integer(value, 1)
  : concatBytes(Uint8Array.of(253), integer(value, 2));
const withSize = value => concatBytes(compact(value.length), value);

function serialize(inputs, outputs, time, scripts) {
  return concatBytes(
    integer(1, 4), integer(time, 4), compact(inputs.length),
    ...inputs.map(({ txid, vout }, index) => concatBytes(
      hexToBytes(txid).reverse(), integer(vout, 4), withSize(scripts[index]), integer(0xffffffff, 4),
    )),
    compact(outputs.length),
    ...outputs.map(({ amount, script }) => concatBytes(integer(amount, 8), withSize(script))),
    integer(0, 4),
  );
}

export function planPayment(coins, amount, feeRate, publicKeyLength) {
  const dust = (feeRate * 600n + 999n) / 1000n;
  if (amount < dust) throw Object.assign(new Error('Payment amount below dust threshold'), { minimum: dust });
  const inputs = [];
  let total = 0n;
  for (const coin of coins.slice(0, 80)) {
    inputs.push(coin);
    total += BigInt(coin.value);
    const size = 14 + (publicKeyLength === 33 ? 150 : 182) * inputs.length + 68;
    const fee = (BigInt(size) * feeRate + 999n) / 1000n;
    if (total < amount + fee) continue;
    const change = total - amount - fee;
    return change >= dust ? { inputs, fee, change } : { inputs, fee: fee + change, change: 0n };
  }
  throw Object.assign(new Error('funds'), { code: 'funds' });
}

export function signPayment({ payment, destination, amount, key, publicKey, hash, time }) {
  const { inputs, change } = payment;
  const ownScript = outputScript({ hash, script: false });
  const outputs = [{ amount, script: outputScript(destination) }];
  if (change) outputs.push({ amount: change, script: ownScript });
  const scripts = inputs.map((coin, index) => {
    const prevScript = hexToBytes(coin.script);
    const p2pk = concatBytes(Uint8Array.of(publicKey.length), publicKey, Uint8Array.of(0xac));
    if (coin.script !== bytesToHex(ownScript) && coin.script !== bytesToHex(p2pk)) throw new Error('Output non appartenente al wallet.');
    const signingScripts = inputs.map((_, i) => i === index ? prevScript : new Uint8Array());
    const digest = hash256(concatBytes(serialize(inputs, outputs, time, signingScripts), integer(1, 4)));
    const signature = secp256k1.sign(digest, key, { prehash: false, lowS: true, format: 'der' });
    const signaturePush = withSize(concatBytes(signature, Uint8Array.of(1)));
    return coin.script === bytesToHex(ownScript) ? concatBytes(signaturePush, withSize(publicKey)) : signaturePush;
  });
  const tx = serialize(inputs, outputs, time, scripts);
  return { hex: bytesToHex(tx), txid: bytesToHex(hash256(tx).reverse()) };
}

export function parseAmount(text) {
  const normalized = text.trim().replace(',', '.');
  if (!/^\d{1,11}(?:\.\d{1,8})?$/.test(normalized)) throw new Error('Inserisci un importo con al massimo 8 decimali.');
  const [units, fraction = ''] = normalized.split('.');
  const amount = BigInt(units) * 100000000n + BigInt(fraction.padEnd(8, '0'));
  if (amount > 0x7fffffffffffffffn) throw new Error('Importo fuori intervallo.');
  return amount;
}

export function formatAmount(value, separator = ',') {
  const amount = BigInt(value);
  const absolute = amount < 0n ? -amount : amount;
  const fraction = String(absolute % 100000000n).padStart(8, '0').replace(/0+$/, '');
  return `${amount < 0n ? '−' : ''}${absolute / 100000000n}${fraction ? `${separator}${fraction}` : ''}`;
}
