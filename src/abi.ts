import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { ToolError } from './errors.ts';

export const ORDERS = '0x0000000000000000000000000000000000000100';
export const STAKING = '0x0000000000000000000000000000000000000400';
export const ZERO = '0x0000000000000000000000000000000000000000';

/** Functions of the order book precompile this kit knows by name. */
export const ORDERS_FUNCTIONS = [
  'placeOrder(uint64 marketId, bool isBuy, uint256 price, uint256 size, uint8 tif)',
  'placeOrderExt(uint64 marketId, bool isBuy, uint256 price, uint256 size, uint8 tif, uint8 flags, uint64 expireAtBlock)',
  'cancelOrder(uint256 orderId)',
  'depositCollateral(uint256 amount)',
  'withdrawCollateral(uint256 amount)',
  'depositTokenCollateral(address token, uint256 amount)',
  'withdrawTokenCollateral(address token, uint256 amount)',
  'getTokenCollateral(address account, address token)',
  'getPosition(uint64 marketId)',
  'getCollateral()',
  'getBestBidAsk(uint64 marketId)',
  'isLiquidatable(address account)',
  'liquidate(address account)',
  'setAgent(address agent, uint64 expiresAtBlock)',
  'revokeAgent(address agent)',
  'agentOf(address agent)',
  'createMarket(bytes32 symbol, uint256 tickSize, uint256 lotSize)',
] as const;

/** Functions of the staking precompile. */
export const STAKING_FUNCTIONS = [
  'delegate(address validator, uint256 amountWei)',
  'undelegate(address validator, uint256 amountWei)',
  'claimRewards(address validator)',
  'withdrawUnbonded()',
  'registerValidator(address identity, uint256 selfStakeWei, uint256 commissionBps, bytes proof)',
  'addSelfStake(address identity, uint256 amountWei)',
  'unregisterValidator(address identity)',
  'rotateValidatorKey(address identity, address newIdentity, bytes proof)',
] as const;

/** Common token calls, so a transaction to a contract can be named. */
export const TOKEN_FUNCTIONS = [
  'transfer(address to, uint256 amount)',
  'approve(address spender, uint256 amount)',
  'transferFrom(address from, address to, uint256 amount)',
  'faucet()',
  'deposit()',
  'withdraw(uint256 amount)',
] as const;

export type Param = { type: string; name: string };
export type Fn = { name: string; signature: string; selector: string; params: Param[] };

export const keccak = (data: Uint8Array): Uint8Array => keccak_256(data);

function parseFn(decl: string): Fn {
  const [, name, args] = /^(\w+)\((.*)\)$/.exec(decl)!;
  const params = args! ? args!.split(',').map((a) => a.trim().split(' ')).map(([type, n]) => ({ type: type!, name: n! })) : [];
  const signature = `${name}(${params.map((p) => p.type).join(',')})`;
  return { name: name!, signature, selector: `0x${bytesToHex(keccak(utf8ToBytes(signature)).slice(0, 4))}`, params };
}

export const ORDERS_ABI: Fn[] = ORDERS_FUNCTIONS.map(parseFn);
export const STAKING_ABI: Fn[] = STAKING_FUNCTIONS.map(parseFn);
export const TOKEN_ABI: Fn[] = TOKEN_FUNCTIONS.map(parseFn);

/** EIP-55 checksum form of an address. */
export function checksum(address: string): string {
  const a = address.slice(2).toLowerCase();
  const h = bytesToHex(keccak(utf8ToBytes(a)));
  return `0x${[...a].map((c, i) => (parseInt(h[i]!, 16) >= 8 ? c.toUpperCase() : c)).join('')}`;
}

/** Validate an address. A mixed-case address must carry a correct checksum, which catches typing mistakes. */
export function parseAddress(value: string, what = 'address'): string {
  const v = value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) {
    throw new ToolError(`${what} must be 0x followed by 40 hex characters`);
  }
  const body = v.slice(2);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && checksum(v) !== v) {
    throw new ToolError(`${what} has a wrong checksum: a character is probably mistyped`);
  }
  return `0x${body.toLowerCase()}`;
}

export function parseHash(value: string): string {
  const v = value.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(v)) throw new ToolError('a transaction hash is 0x followed by 64 hex characters');
  return v;
}

function encodeWord(type: string, value: unknown): string {
  if (type === 'bool') {
    if (typeof value !== 'boolean') throw new Error('bool expected');
    return (value ? '1' : '0').padStart(64, '0');
  }
  if (type === 'address') return parseAddress(String(value)).slice(2).padStart(64, '0');
  const m = /^uint(\d+)$/.exec(type);
  if (m) {
    const v = BigInt(value as bigint | number);
    if (v < 0n || v >= 1n << BigInt(m[1]!)) throw new Error(`${type} out of range`);
    return v.toString(16).padStart(64, '0');
  }
  throw new Error(`cannot encode ${type}`);
}

/** Calldata for a function of the order book precompile (static argument types only). */
export function encodeCall(name: string, args: unknown[] = [], abi: Fn[] = ORDERS_ABI): string {
  const fn = abi.find((f) => f.name === name);
  if (!fn) throw new Error(`unknown function ${name}`);
  if (fn.params.length !== args.length) throw new Error(`${fn.signature} takes ${fn.params.length} arguments`);
  return fn.selector + fn.params.map((p, i) => encodeWord(p.type, args[i])).join('');
}

/** The 32-byte words of an ABI answer. */
export function words(data: string): bigint[] {
  const hex = data.replace(/^0x/, '');
  const out: bigint[] = [];
  for (let i = 0; i + 64 <= hex.length; i += 64) out.push(BigInt(`0x${hex.slice(i, i + 64)}`));
  return out;
}

export const wordToAddress = (w: bigint): string => `0x${(w & ((1n << 160n) - 1n)).toString(16).padStart(40, '0')}`;

/** Two's complement word to a signed number. */
export const wordToInt = (w: bigint): bigint => (w >= 1n << 255n ? w - (1n << 256n) : w);

/** Name a call and its static arguments. Dynamic arguments (bytes) are left out. */
export function decodeCall(data: string, abi: Fn[]): { fn: Fn; args: Record<string, string | boolean> } | null {
  const fn = abi.find((f) => f.selector === data.slice(0, 10).toLowerCase());
  if (!fn) return null;
  const w = words(`0x${data.slice(10)}`);
  const args: Record<string, string | boolean> = {};
  fn.params.forEach((p, i) => {
    const word = w[i];
    if (word === undefined) return;
    if (p.type === 'address') args[p.name] = wordToAddress(word);
    else if (p.type === 'bool') args[p.name] = word !== 0n;
    else if (p.type.startsWith('uint')) args[p.name] = word.toString();
    else if (p.type === 'bytes32') args[p.name] = `0x${word.toString(16).padStart(64, '0')}`;
  });
  return { fn, args };
}

/** The text of a Solidity Error(string), or null. */
export function decodeRevert(data: unknown): string | null {
  if (typeof data !== 'string' || !data.startsWith('0x08c379a0')) return null;
  const w = words(`0x${data.slice(10)}`);
  const len = Number(w[1] ?? 0n);
  if (!Number.isSafeInteger(len) || len > 1024) return null;
  const hex = data.slice(10 + 128, 10 + 128 + len * 2);
  if (hex.length !== len * 2) return null;
  return new TextDecoder().decode(hexToBytes(hex));
}
