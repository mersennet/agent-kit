/**
 * Example bot for the Mersennet testnet. It reads the order book, places one
 * small order that waits below the market, watches it, cancels it and stops.
 * It shows how the pieces fit together. It is not a trading strategy.
 *
 *   ACCOUNT=0x... node bot.ts               dry run: checks everything, sends nothing
 *   SEND=1 TRADING_KEY=0x... node bot.ts    really places and cancels the order
 *
 * TRADING_KEY is a key you gave permission with setAgent, not the key of your money.
 * Other settings: MARKET (1), SIZE (1), MAX_MRSN (200), PERCENT_AWAY (2),
 * WATCH_SECONDS (30), RPC_URL, CHAIN_ID.
 */
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const setting = (name: string, fallback: number) => {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1) stop(`${name} must be a whole number above 0`);
  return n;
};
function stop(message: string): never {
  console.error(message);
  process.exit(1);
}
const say = (text: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const send = process.env.SEND === '1';
const chainId = setting('CHAIN_ID', 131071);
const marketId = setting('MARKET', 1);
const size = BigInt(setting('SIZE', 1));
const maxMrsn = setting('MAX_MRSN', 200);
const away = BigInt(setting('PERCENT_AWAY', 2));
const watchSeconds = setting('WATCH_SECONDS', 30);

const chain = defineChain({
  id: chainId,
  name: 'Mersennet Testnet',
  nativeCurrency: { name: 'MRSN', symbol: 'MRSN', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC_URL ?? 'https://rpc.mersennet.com'] } },
});
const client = createPublicClient({ chain, transport: http(undefined, { timeout: 10_000 }) });
const book = '0x0000000000000000000000000000000000000100';
const abi = parseAbi([
  'function placeOrderExt(uint64 marketId, bool isBuy, uint256 price, uint256 size, uint8 tif, uint8 flags, uint64 expireAtBlock) returns (uint256 orderId, uint256 filled, uint256 remaining)',
  'function cancelOrder(uint256 orderId) returns (bool)',
  'function agentOf(address agent) view returns (address owner, uint64 expiresAtBlock)',
  'function getBestBidAsk(uint64 marketId) view returns (uint256 bid, uint256 ask)',
]);
const POST_ONLY = 1;
let ifItBreaks = 'nothing was sent';

type Market = { id: number; symbol: string; tickSize: string; priceScale: number; status: string };
type Order = { id: string; market_id: string; price: string; size: string };
const rpc = <T>(method: string, ...params: unknown[]) => client.request({ method, params } as any) as Promise<T>;
const openOrders = (owner: Address) => rpc<Order[]>('mersennet_orders_getOpenOrders', owner);

async function main(): Promise<void> {
  if (chainId === 8191) stop('this example is for the testnet only');
  if ((await client.getChainId()) !== chainId) stop(`the node is not on chain ${chainId}`);

  // 1. Who trades? With a trading key, orders belong to the account that gave the permission.
  const key = send ? privateKeyToAccount((process.env.TRADING_KEY ?? stop('SEND=1 needs TRADING_KEY')) as Hex) : null;
  delete process.env.TRADING_KEY;
  let account = (key?.address ?? process.env.ACCOUNT ?? stop('set ACCOUNT to the address to check for')) as Address;
  const signer = account;
  const height = await client.getBlockNumber();
  if (key) {
    const [owner, until] = await client.readContract({ address: book, abi, functionName: 'agentOf', args: [key.address] });
    if (BigInt(owner) === 0n || (until !== 0n && until <= height)) stop('TRADING_KEY has no running permission: the owner calls setAgent first');
    account = owner;
    say(`key ${key.address} trades for ${owner}`);
  }

  // 2. Choose a price that waits: some percent below the best bid, on the price step.
  const market = (await rpc<Market[]>('mersennet_orders_getMarkets')).find((m) => m.id === marketId) ?? stop(`there is no market ${marketId}`);
  if (market.status !== 'active') stop('the market is halted');
  const [bid, ask] = await client.readContract({ address: book, abi, functionName: 'getBestBidAsk', args: [BigInt(marketId)] });
  if (!bid) stop('nobody is buying on this market now');
  const tick = BigInt(market.tickSize);
  const price = ((bid * (100n - away)) / 100n / tick) * tick;
  const usd = (p: bigint) => Number(p) / market.priceScale;
  const value = usd(price * size);
  say(`market ${marketId}: bid ${usd(bid)}, ask ${usd(ask)}. Order: buy ${size} at ${usd(price)} USD, worth ${value} MRSN`);
  if (price <= 0n) stop('the price step of this market is too large for this order');
  if (value > maxMrsn) stop(`that is more than MAX_MRSN (${maxMrsn})`);

  // 3. Trial run. The order also ends by itself some blocks after we stop watching, in case this program dies.
  const expireAt = height + BigInt(Math.ceil(watchSeconds / 2) + 60);
  const order = { address: book, abi, functionName: 'placeOrderExt', args: [BigInt(marketId), true, price, size, 0, POST_ONLY, expireAt], account: key ?? signer } as const;
  try {
    await client.simulateContract(order);
  } catch (e) {
    const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    if (revert instanceof ContractFunctionRevertedError) stop(`the chain would refuse the order: ${revert.reason ?? 'no reason given'}`);
    throw e;
  }
  if (!key) return say('dry run: the chain would accept this order. Nothing was sent. SEND=1 places it.');

  // 4. Place it. From here on, whatever happens, the last step is the cancel.
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => (stopping = true));
  const wallet = createWalletClient({ account: key, chain, transport: http() });
  const before = new Set((await openOrders(account)).map((o) => o.id));
  ifItBreaks = `an order that is still open ends by itself at block ${expireAt}`;
  const hash = await wallet.writeContract({ ...order, account: key, gas: 120_000n });
  const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval: 1_000, timeout: 60_000 });
  if (receipt.status !== 'success') stop(`the order failed: ${hash}`);
  // Receipts do not carry the order id: it is the new open order at our price.
  const mine = (await openOrders(account)).find((o) => !before.has(o.id) && BigInt(o.market_id) === BigInt(marketId) && BigInt(o.price) === price);
  if (!mine) return say(`placed in ${hash}, and already gone from the book`);
  const id = BigInt(mine.id);
  say(`order ${id} waits on the book (${hash})`);

  try {
    // 5. Watch it, one look per block.
    const end = Date.now() + watchSeconds * 1_000;
    let left = BigInt(mine.size);
    while (!stopping && Date.now() < end) {
      await sleep(2_000);
      const now = (await openOrders(account).catch(() => null))?.find((o) => BigInt(o.id) === id);
      if (now === undefined && (await openOrders(account)).every((o) => BigInt(o.id) !== id)) return say('the order is gone from the book: filled, or cancelled from somewhere else');
      if (now && BigInt(now.size) !== left) say(`partly filled, ${(left = BigInt(now.size))} left`);
    }
  } finally {
    // 6. Cancel and check. A cancel that finds nothing also succeeds as a transaction, so look at the book.
    if ((await openOrders(account)).some((o) => BigInt(o.id) === id)) {
      const cancel = await wallet.writeContract({ address: book, abi, functionName: 'cancelOrder', args: [id], gas: 80_000n });
      await client.waitForTransactionReceipt({ hash: cancel, pollingInterval: 1_000, timeout: 60_000 });
      const still = (await openOrders(account)).some((o) => BigInt(o.id) === id);
      say(still ? `order ${id} is still open: cancel it in the terminal, it ends by itself at block ${expireAt}` : `order ${id} is cancelled (${cancel})`);
    }
  }
}

main().catch((e: unknown) => stop(`${e instanceof BaseError ? e.shortMessage : (e as Error).message} (${ifItBreaks})`));
