import { readFileSync, statSync } from 'node:fs';
import { hexToBytes } from '@noble/hashes/utils.js';
import { ORDERS, ORDERS_ABI, checksum, decodeCall } from './abi.ts';
import type { Chain } from './chain.ts';
import { ToolError } from './errors.ts';
import { explainTransaction } from './explain.ts';
import { OrderCount, checkOrder, parseLimits, type Limits } from './limits.ts';
import { MAINNET_CHAIN_ID } from './network.ts';
import { prepareCancel, prepareOrder, type OrderInput, type Prepared, type UnsignedTx } from './orders.ts';
import { RpcError } from './rpc.ts';
import { cleanText } from './text.ts';
import { addressOf, signTx } from './tx.ts';
import { WEI, weiToMrsn } from './units.ts';

type Env = Record<string, string | undefined>;

/** The most a trading key may hold unless the owner says otherwise. 0.5 MRSN pays for thousands of orders. */
export const MAX_KEY_BALANCE_MRSN = 5n;
export const OWNER_KEY_ENV = 'MERSENNET_ALLOW_ANY_KEY';
export const OWNER_KEY_VALUE = 'yes-this-key-can-lose-its-funds';
const KEY_ENV = ['MERSENNET_AGENT_KEY', 'MERSENNET_AGENT_KEY_FILE'] as const;

export const keyIsSet = (env: Env = process.env): boolean => KEY_ENV.some((k) => Boolean(env[k]?.trim()));

function readKey(env: Env): Uint8Array {
  let text = env.MERSENNET_AGENT_KEY?.trim();
  if (!text) {
    const file = env.MERSENNET_AGENT_KEY_FILE!.trim();
    try {
      if (process.platform !== 'win32' && statSync(file).mode & 0o077) {
        throw new ToolError('signing is off: the key file can be read by other users of this computer', 'Run: chmod 600 on the file.');
      }
      text = readFileSync(file, 'utf8').trim();
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError('signing is off: the key file cannot be read');
    }
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(text)) throw new ToolError('signing is off: the key must be 64 hex characters');
  return hexToBytes(text.replace(/^0x/, ''));
}

/**
 * Signs orders and cancels, nothing else, inside the owner's limits. The key
 * stays in a private field: it is never returned, printed or put in an error.
 */
export class Signer {
  readonly address: string;
  readonly limits: Limits;
  readonly anyKey: boolean;
  readonly #key: Uint8Array;
  private readonly chain: Chain;
  private readonly count: OrderCount;
  private queue: Promise<unknown> = Promise.resolve();

  /** Reads the key and the limits, and takes the key out of the environment. */
  constructor(chain: Chain, env: Env = process.env) {
    this.chain = chain;
    if (!chain.net.testnet || chain.net.chainId === MAINNET_CHAIN_ID) throw new ToolError('signing is off: this server signs for the testnet only');
    this.limits = parseLimits(env);
    this.#key = readKey(env);
    delete env.MERSENNET_AGENT_KEY;
    this.address = addressOf(this.#key);
    this.anyKey = env[OWNER_KEY_ENV] === OWNER_KEY_VALUE;
    this.count = new OrderCount(this.address, chain.net.chainId);
  }

  /** Refuse a key that is more than a trading key. Asked before every signature, because it can change. */
  async checkKey(): Promise<{ owner: string; is_trading_key: boolean; expires_at_block: number | null; problems: string[] }> {
    const [grant, balance, own] = await Promise.all([
      this.chain.agentOf(this.address),
      this.chain.balance(this.address),
      this.chain.account(this.address),
    ]);
    const problems: string[] = [];
    if (!grant) problems.push('it is not a trading key: no account has given it a running permission with setAgent');
    if (balance > MAX_KEY_BALANCE_MRSN * WEI) problems.push(`it holds ${weiToMrsn(balance, 2)} MRSN; a trading key needs about 0.5 MRSN for fees and at most ${MAX_KEY_BALANCE_MRSN}`);
    if (own.collateral > 0n || own.positions.length || own.tokenCollateral.some((t) => t.amount > 0n)) problems.push('it has trading collateral or positions of its own');
    return { owner: grant?.owner ?? this.address, is_trading_key: Boolean(grant), expires_at_block: grant?.expiresAtBlock || null, problems };
  }

  private async requireKey(): Promise<void> {
    const { problems } = await this.checkKey();
    if (problems.length && !this.anyKey) {
      throw new ToolError(`this server does not sign with this key: ${problems.join('; ')}`, 'Make a new key, give it permission with prepare_trading_key, and keep only fee money on it. The README explains the override.');
    }
  }

  async status() {
    const key = await this.checkKey();
    const { markets, maxOrderMrsn, maxOrdersPerHour } = this.limits;
    const used = this.count.used();
    return {
      signing: key.problems.length && !this.anyKey ? 'refused' : 'on',
      key_address: checksum(this.address),
      trades_for: checksum(key.owner),
      is_trading_key: key.is_trading_key,
      expires_at_block: key.expires_at_block,
      ...(key.problems.length ? { problems: key.problems, override: this.anyKey ? 'the owner allowed this key anyway' : 'not set' } : {}),
      limits: { markets, max_order_mrsn: maxOrderMrsn.toString(), max_orders_per_hour: maxOrdersPerHour },
      orders_left_this_hour: Math.max(0, maxOrdersPerHour - used),
      most_it_can_add_per_hour_mrsn: (maxOrderMrsn * BigInt(maxOrdersPerHour)).toString(),
      where_limits_live: 'In this program on your computer. The chain does not know them: whoever has the key itself is not bound by them.',
    };
  }

  async placeOrder(input: Omit<OrderInput, 'from'>) {
    return this.serial(async () => {
      await this.requireKey();
      const plan = await prepareOrder(this.chain, { ...input, from: this.address });
      checkOrder(this.limits, plan.market, plan.exposure);
      const tx = this.ready(plan);
      this.count.take(this.limits.maxOrdersPerHour);
      return { summary: plan.summary, worst_case: plan.worst_case, ...(await this.send(tx)) };
    });
  }

  /** A cancel only takes risk away, so it is not counted against the hourly limit. */
  async cancelOrder(input: { order_id: string | number }) {
    return this.serial(async () => {
      await this.requireKey();
      const plan = await prepareCancel(this.chain, { ...input, from: this.address });
      const tx = this.ready(plan);
      return { summary: plan.summary, ...(await this.send(tx)) };
    });
  }

  private ready(plan: Prepared): UnsignedTx {
    if (!plan.ready || !plan.transaction) {
      const failed = plan.checks.filter((c) => c.result === 'failed').map((c) => `${c.check}: ${c.detail}`);
      throw new ToolError(`not signed: ${failed.join('; ')}`, undefined, { summary: plan.summary });
    }
    return plan.transaction;
  }

  /** The last gate before the key is used: this chain, this contract, these calls, no MRSN attached. */
  private assertAllowed(tx: UnsignedTx): void {
    const call = decodeCall(tx.data, ORDERS_ABI)?.fn.name ?? '';
    if (tx.chainId !== this.chain.net.chainId || tx.to !== ORDERS || BigInt(tx.value) !== 0n || !['placeOrder', 'placeOrderExt', 'cancelOrder'].includes(call)) {
      throw new ToolError('not signed: this server signs orders and cancels on the testnet, nothing else');
    }
  }

  private async send(tx: UnsignedTx) {
    this.assertAllowed(tx);
    const nonce = await this.chain.nonce(this.address, 'pending');
    const { raw, hash } = signTx(tx, nonce, this.#key);
    const link = { hash, explorer: `${this.chain.net.explorerUrl}/tx/${hash}` };
    try {
      await this.chain.rpc.call('eth_sendRawTransaction', [raw]);
    } catch (e) {
      if (e instanceof RpcError) throw new ToolError(`the node refused the transaction: ${cleanText(e.data ?? e.message, 160)}`, 'Nothing was placed.', link);
      return { sent: 'unknown', ...link, note: 'The node did not answer. The transaction may still run: check it with explain_transaction before sending another.' };
    }
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 1_250));
      const receipt = await this.chain.rpc.call<{ status: string } | null>('eth_getTransactionReceipt', [hash]).catch(() => null);
      if (receipt) {
        // It ran. If reading the details fails now, that must not look like a failed order.
        const result = await explainTransaction(this.chain, hash).catch(() => null);
        if (!result) return { sent: 'yes', ...link, status: receipt.status === '0x1' ? 'success' : 'failed', note: 'It ran, but the details could not be read. Use explain_transaction.' };
        const { hash: _h, explorer: _e, ...rest } = result;
        return { sent: 'yes', ...link, result: rest };
      }
    }
    return { sent: 'yes', ...link, note: 'Not in a block after 15 seconds. Check it with explain_transaction before sending another.' };
  }

  /** One signature at a time, so two calls never use the same number. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
