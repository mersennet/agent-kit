import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { keccak } from './abi.ts';
import type { UnsignedTx } from './orders.ts';

type Item = Uint8Array | Item[];

const minimal = (n: bigint): Uint8Array => {
  if (n === 0n) return new Uint8Array();
  const h = n.toString(16);
  return hexToBytes(h.length % 2 ? `0${h}` : h);
};

const header = (offset: number, length: number): Uint8Array => {
  if (length < 56) return Uint8Array.of(offset + length);
  const l = minimal(BigInt(length));
  return concatBytes(Uint8Array.of(offset + 55 + l.length), l);
};

export function rlp(item: Item): Uint8Array {
  if (item instanceof Uint8Array) {
    return item.length === 1 && item[0]! < 0x80 ? item : concatBytes(header(0x80, item.length), item);
  }
  const body = concatBytes(...item.map(rlp));
  return concatBytes(header(0xc0, body.length), body);
}

export function addressOf(key: Uint8Array): string {
  const pub = secp256k1.getPublicKey(key, false).slice(1);
  return `0x${bytesToHex(keccak(pub).slice(-20))}`;
}

/** Sign an EIP-1559 transaction. Returns the raw transaction and its hash. */
export function signTx(tx: UnsignedTx, nonce: number, key: Uint8Array): { raw: string; hash: string } {
  const fields: Item[] = [
    minimal(BigInt(tx.chainId)),
    minimal(BigInt(nonce)),
    minimal(BigInt(tx.maxPriorityFeePerGas)),
    minimal(BigInt(tx.maxFeePerGas)),
    minimal(BigInt(tx.gas)),
    hexToBytes(tx.to.slice(2)),
    minimal(BigInt(tx.value)),
    hexToBytes(tx.data.slice(2)),
    [],
  ];
  const typed = (f: Item[]) => concatBytes(Uint8Array.of(2), rlp(f));
  const sig = secp256k1.sign(keccak(typed(fields)), key, { prehash: false, lowS: true, format: 'recovered' });
  // Recovered format: one recovery byte, then r and s of 32 bytes each.
  const v = BigInt(sig[0]!);
  const r = BigInt(`0x${bytesToHex(sig.slice(1, 33))}`);
  const s = BigInt(`0x${bytesToHex(sig.slice(33, 65))}`);
  const raw = typed([...fields, minimal(v), minimal(r), minimal(s)]);
  return { raw: `0x${bytesToHex(raw)}`, hash: `0x${bytesToHex(keccak(raw))}` };
}
