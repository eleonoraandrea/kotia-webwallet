import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { bytesToHex } from '@noble/hashes/utils.js';
import { parseAddress, parseAmount, planPayment, signPayment } from '../src/lib/kotia.mjs';
import { createSeed, exportBackup, restoreBackup, restoreSeed } from '../src/lib/recovery.mjs';

async function sparePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function eventually(fn) {
  let failure;
  for (let i = 0; i < 80; i++) {
    try { return await fn(); }
    catch (error) { failure = error; }
    await setTimeout(200);
  }
  throw failure;
}

test('Kotia regtest: restore seed and JSON, receive, sign, broadcast and confirm', { timeout: 360000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kotia-test-'));
  const rpcPort = await sparePort();
  const webPort = await sparePort();
  const origin = `http://127.0.0.1:${webPort}`;
  const flags = ['-regtest', `-datadir=${directory}`, `-rpcport=${rpcPort}`];
  const children = [];
  function start(command, flags, env) {
    const child = spawn(command, flags, { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...env } });
    children.push(child);
    child.stderr.on('data', data => t.diagnostic(data.toString().trim()));
  }
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }));
    await rm(directory, { recursive: true, force: true });
  });
  start('bin/kotiad', [...flags, '-listen=0', '-dnsseed=0', '-disablewallet', '-staking=0']);
  const invoke = promisify(execFile);
  const cli = async (...args) => JSON.parse((await invoke('bin/kotia-cli', [...flags, ...args], { timeout: 300000 })).stdout);
  await eventually(async () => assert.equal(await cli('getblockcount'), 0));
  start(process.execPath, ['server/index.mjs'], {
    PORT: String(webPort), PUBLIC_ORIGIN: origin, KOTIA_NETWORK: 'regtest', ENABLE_SEND: '1',
    WEB_DATA: join(directory, 'web'), RPC_URL: `http://127.0.0.1:${rpcPort}`,
    RPC_COOKIE: join(directory, 'regtest', '.cookie'),
  });
  const request = async (path, data) => {
    const headers = {};
    if (data) Object.assign(headers, { Origin: origin, 'Content-Type': 'application/json' });
    const response = await fetch(`${origin}/api/${path}`, { headers, ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  await eventually(async () => assert.equal((await request('status')).data.ready, true));

  const signer = restoreSeed(createSeed(), 'regtest');
  const { address: source } = signer;
  const recipient = restoreSeed(createSeed(), 'regtest');
  const { address: destination } = recipient;
  const backup = exportBackup(signer);
  assert.equal(restoreBackup(backup, 'regtest').address, source);
  assert.throws(() => restoreBackup(backup, 'main'), { code: 'wrongNetwork' });
  assert.throws(() => restoreBackup(backup.replace(source, destination), 'regtest'), { code: 'wrongAddress' });
  assert.equal((await cli('validateaddress', source)).isvalid, true);
  assert.equal((await cli('validateaddress', destination)).isvalid, true);
  const lookup = { keyHash: bytesToHex(signer.hash) };
  assert.equal((await request('wallet', {})).status, 400);
  for (let i = 0; i < 13; i++) await cli('generatetoaddress', '1', source);
  const wallet = await eventually(async () => {
    const { data } = await request('wallet', lookup);
    assert.equal(data.index.indexed, 13);
    assert.equal(data.index.ready, true);
    assert.ok(BigInt(data.available) > 0n && data.inputs.length);
    return data;
  });
  const amount = parseAmount('1,5');
  const payment = planPayment(wallet.inputs, amount, 2n * BigInt(wallet.index.feeRate), signer.publicKey.length);
  const signed = signPayment({ payment, destination: parseAddress(destination, 'regtest'), amount, ...signer, time: Math.floor(Date.now() / 1000) });
  const wrong = await request('broadcast', { keyHash: bytesToHex(recipient.hash), hex: signed.hex });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.data.error, 'spent');
  const broadcast = await request('broadcast', { ...lookup, hex: signed.hex });
  assert.deepEqual(broadcast.data, { txid: signed.txid });
  await cli('generatetoaddress', '1', destination);
  await eventually(async () => {
    const { data } = await request('wallet', lookup);
    const tx = data.history.find(row => row.txid === signed.txid);
    assert.equal(BigInt(tx.value), -amount - payment.fee);
  });
});
