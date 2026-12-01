import { HDKey } from '@scure/bip32';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { cashAddress, hash160, legacyAddress, networks } from './kotia.mjs';
import { WalletError } from './locales.mjs';

const format = 'kotia-webwallet';
export const derivation = "m/0'/0'/0'";
export const createSeed = () => generateMnemonic(wordlist, 128);

export function restoreSeed(text, network) {
  const phrase = text.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');
  if (!validateMnemonic(phrase, wordlist)) throw new WalletError('invalidSeed');
  const seed = mnemonicToSeedSync(phrase);
  const root = HDKey.fromMasterSeed(seed);
  seed.fill(0);
  const child = root.derive(derivation);
  const key = Uint8Array.from(child.privateKey);
  root.wipePrivateData();
  child.wipePrivateData();
  const publicKey = secp256k1.getPublicKey(key, true);
  const hash = hash160(publicKey);
  return {
    phrase, key, publicKey, hash, network,
    address: legacyAddress(hash, false, network),
    cashaddr: cashAddress(hash, false, network),
  };
}

export function exportBackup(wallet) {
  return JSON.stringify({
    format, version: 1, network: wallet.network, derivation,
    address: wallet.address, cashaddr: wallet.cashaddr, mnemonic: wallet.phrase,
  }, null, 2);
}

export function restoreBackup(text, network) {
  let data;
  try { data = JSON.parse(text); }
  catch { throw new WalletError('invalidJson'); }
  if (data?.format !== format || data.version !== 1 || data.derivation !== derivation ||
    !Object.hasOwn(networks, data.network) || typeof data.mnemonic !== 'string' || typeof data.address !== 'string') {
    throw new WalletError('invalidBackup');
  }
  if (data.network !== network) throw new WalletError('wrongNetwork');
  const restored = restoreSeed(data.mnemonic, network);
  const known = [restored.address, restored.cashaddr].includes(data.address) || data.address === data.cashaddr;
  if (!known) {
    restored.key.fill(0);
    throw new WalletError('wrongAddress');
  }
  return restored;
}
