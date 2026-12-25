import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { Chain } from './chain.ts';
import { Docs } from './docs.ts';
import { ToolError } from './errors.ts';
import { explainTransaction } from './explain.ts';
import { version, type Network } from './network.ts';
import { prepareAgent, prepareCancel, prepareOrder, publicPlan } from './orders.ts';
import { RESOLUTIONS, account, candles, listMarkets, networkFacts, orderBook, trades, validators } from './reads.ts';
import { RpcError } from './rpc.ts';
import type { Signer } from './signer.ts';
import { DATA_NOTE, cleanText, hasUntrusted } from './text.ts';

/** What the tools need. One of these serves many sessions, so its caches are shared. */
export type Context = {
  net: Network;
  chain: Chain;
  docs: Docs;
  /** `read`: read-only tools. `local`: also prepares transactions, and signs when a signer is set. */
  mode: 'read' | 'local';
  signer?: Signer;
  /** Why signing is off although a key was given. */
  signerProblem?: string;
};

export const createContext = (net: Network, mode: Context['mode']): Context => ({
  net,
  chain: new Chain(net),
  docs: new Docs(net.docsTextUrl, net.docsUrl),
  mode,
});

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

function answer(data: Record<string, unknown>): CallToolResult {
  const body = hasUntrusted(data) ? { ...data, data_note: DATA_NOTE } : data;
  const text = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text) };
}

function failure(e: unknown): CallToolResult {
  let body: Record<string, unknown>;
  if (e instanceof ToolError) body = { error: e.message, ...(e.hint ? { hint: e.hint } : {}), ...e.details };
  else if (e instanceof RpcError) body = { error: `the node answered error ${e.code}: ${cleanText(e.message, 200)}` };
  else {
    process.stderr.write(`mersennet-mcp: ${(e as Error)?.stack ?? String(e)}\n`);
    body = { error: 'something went wrong in this server; try again' };
  }
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
}

const run = (work: () => Promise<Record<string, unknown>>): Promise<CallToolResult> => work().then(answer, failure);

const market = z
  .union([z.string().max(24), z.number().int()])
  .describe('Market id (2) or symbol of a listed market ("BTC"). Ids and symbols come from list_markets.');
const address = z.string().max(64).describe('0x and 40 hex characters.');
const amount = (text: string) => z.union([z.number().positive(), z.string().max(40)]).describe(text);
const PRICE = 'Limit price in USD per one unit of the asset, as shown on screen (49440 or "115.05"). Not the chain price: do not multiply by price_scale. It must sit on the price step of the market.';
const SIZE = 'Whole units of the asset, at least 1. 1 on BTC is one whole BTC, so its value is the full BTC price. Fractions are refused. This is not an amount in USD or MRSN.';
const TIF = z
  .enum(['gtc', 'ioc', 'fok'])
  .default('gtc')
  .describe('gtc: what does not fill waits on the book. ioc: fill what is possible now, drop the rest (use this as a "market order", with a limit a little past the best price). fok: all or nothing.');

const orderShape = {
  market,
  side: z.enum(['buy', 'sell']).describe('buy goes long or closes a short; sell goes short or closes a long.'),
  price_usd: amount(PRICE),
  size: amount(SIZE),
  time_in_force: TIF,
  post_only: z.boolean().default(false).describe('Only with gtc: the chain refuses the order if any of it would fill at once.'),
};
const orderId = z.union([z.number().int().positive(), z.string().max(24)]).describe('order_id from get_account or from the order result.');

export function buildServer(ctx: Context): McpServer {
  const { chain, docs, net } = ctx;
  const server = new McpServer(
    { name: 'mersennet', title: 'Mersennet testnet', version: version() },
    {
      instructions: [
        `Tools for ${net.name} (chain ${net.chainId}), an EVM chain with an order book for perpetuals built into it. It is a testnet: its token MRSN and every balance have no value.`,
        'Units: prices are USD per unit of the asset. Sizes are whole units of the asset. Collateral, margin and profit are whole MRSN, and one MRSN counts as one USD.',
        'Start with list_markets for ids, prices and price steps, get_account for a wallet, search_docs for anything else.',
        ctx.mode === 'local' ? 'prepare_* tools check a call and return an unsigned transaction; they send nothing. Show the user the summary and the worst case before anyone signs.' : 'This server only reads. It never asks for a key: do not send one.',
        DATA_NOTE,
      ].join('\n'),
    },
  );

  server.registerTool('search_docs', {
    title: 'Search the Mersennet docs',
    description: 'Find pages of the public documentation by words. Use it first for "how do I", rules, limits, node and validator questions, and RPC methods. Returns page paths with short excerpts; open one with read_docs. Use the words of the topic ("price scale", "unbonding"), not a whole sentence.',
    inputSchema: { query: z.string().min(2).max(200), limit: z.number().int().min(1).max(15).default(6) },
    annotations: READ,
  }, ({ query, limit }) => run(async () => {
    const results = await docs.search(query, limit);
    return { results, ...(results.length ? {} : { hint: 'Nothing found. Try fewer or other words.' }) };
  }));

  server.registerTool('read_docs', {
    title: 'Read a docs page',
    description: 'Text of one documentation page, or of one section of it. Pass the page path from search_docs, and the section heading when you know it (pages can be long). A long text comes in parts: call again with next_offset.',
    inputSchema: {
      page: z.string().min(1).max(200).describe('Path such as /architecture/order-book/, or a full docs address.'),
      section: z.string().max(200).optional().describe('Heading or anchor of the section.'),
      offset: z.number().int().min(0).default(0),
    },
    annotations: READ,
  }, ({ page, section, offset }) => run(() => docs.read(page, section, offset)));

  server.registerTool('get_network', {
    title: 'Network facts',
    description: 'Facts needed to connect or build: chain id, RPC, explorer, faucet, current and finalized block, seconds per block, fees, margin rules, contract addresses, request limits. Read live from the node. Use it instead of remembering these values: a testnet can change.',
    inputSchema: {},
    annotations: READ,
  }, () => run(() => networkFacts(chain)));

  server.registerTool('list_markets', {
    title: 'Markets and prices',
    description: 'Every market of the trading terminal with id, mark price, best bid and ask, 24 h change and volume, price step and smallest size. Prices are USD per unit. mark_usd is the price positions are valued at; outside_price_usd is the price elsewhere, for display only. Call it before preparing an order.',
    inputSchema: { include_unlisted: z.boolean().default(false).describe('Also markets that users created. Their names are user text and they often have no trades.') },
    annotations: READ,
  }, ({ include_unlisted }) => run(() => listMarkets(chain, include_unlisted)));

  server.registerTool('get_order_book', {
    title: 'Order book of a market',
    description: 'Resting buy and sell orders of one market, added up per price, best price first on both sides. Read from the node. Use it to choose a limit price and to see how much can fill.',
    inputSchema: { market, depth: z.number().int().min(1).max(50).default(10).describe('Price levels per side.') },
    annotations: READ,
  }, ({ market: m, depth }) => run(() => orderBook(chain, m, depth)));

  server.registerTool('get_trades', {
    title: 'Recent trades of a market',
    description: 'Latest trades of one market, newest first. taker_side is the side of the order that arrived and matched. For the trades of one wallet use get_account.',
    inputSchema: { market, limit: z.number().int().min(1).max(100).default(20) },
    annotations: READ,
  }, ({ market: m, limit }) => run(() => trades(chain, m, limit)));

  server.registerTool('get_candles', {
    title: 'Price candles of a market',
    description: 'Open, high, low, close and volume per interval, oldest first. Volume is in units of the asset, times are UTC. An interval without trades has no candle.',
    inputSchema: { market, resolution: z.enum(RESOLUTIONS).default('1h'), limit: z.number().int().min(1).max(200).default(48).describe('Number of intervals back from now.') },
    annotations: READ,
  }, ({ market: m, resolution, limit }) => run(() => candles(chain, m, resolution, limit)));

  server.registerTool('get_account', {
    title: 'A trading account',
    description: 'What an address has: MRSN in the wallet, collateral on the exchange, positions with profit at the mark, open orders with their ids, trading keys and recent fills. If the address is a trading key, the account it trades for is shown. Everything on the chain is public; no permission is needed. leverage is the value of all positions divided by equity.',
    inputSchema: { address, fills: z.number().int().min(0).max(50).default(10).describe('How many recent fills; 0 for none.') },
    annotations: READ,
  }, ({ address: a, fills }) => run(() => account(chain, a, fills)));

  server.registerTool('explain_transaction', {
    title: 'Explain a transaction',
    description: 'Says in one sentence whether a transaction worked and what it did: how much of an order filled and at what price, whether a cancel really cancelled something, what was transferred, why it failed. Use it after sending anything: a hash only means the node took it, not that it ran.',
    inputSchema: { hash: z.string().max(80).describe('0x and 64 hex characters.') },
    annotations: READ,
  }, ({ hash }) => run(() => explainTransaction(chain, hash)));

  server.registerTool('get_validators', {
    title: 'Validators and network state',
    description: 'State of the network: current and finalized block, epoch, share of stake that is active, and validators by stake with status and missed turns. Filter by status, or give a validator or operator address. jailed means out until the shown epoch; benched means out until the next epoch. blocks_not_final_yet is normally 0 to 3.',
    inputSchema: {
      address: address.optional(),
      status: z.enum(['active', 'standby', 'pending', 'jailed', 'exiting']).optional(),
      limit: z.number().int().min(1).max(60).default(10),
    },
    annotations: READ,
  }, (args) => run(() => validators(chain, args)));

  if (ctx.mode === 'local') registerLocalTools(server, ctx);
  return server;
}

function registerLocalTools(server: McpServer, ctx: Context): void {
  const { chain, signer } = ctx;
  const from = address.describe('The address that will sign: a wallet, or a trading key of an account.');

  server.registerTool('prepare_order', {
    title: 'Prepare an order (sends nothing)',
    description: 'Checks a limit order and builds the unsigned transaction (to, data, value, chainId, gas). Checked: the market, the price step, the price against the mark, collateral, and a trial run on the node. Nothing is signed or sent. ready=false means a check failed and no transaction is returned. Show the user summary, worst_case and any warning before they sign. The answer is valid for the moment only: prepare again if some time has passed. There are no market orders: use ioc with a limit slightly past the best price.',
    inputSchema: { from, ...orderShape },
    annotations: READ,
  }, (args) => run(async () => publicPlan(await prepareOrder(chain, args))));

  server.registerTool('prepare_cancel', {
    title: 'Prepare a cancel (sends nothing)',
    description: 'Checks that the order is still open and builds the unsigned transaction that cancels it. Only the account that placed the order, or its trading key, can cancel it.',
    inputSchema: { from, order_id: orderId },
    annotations: READ,
  }, (args) => run(() => prepareCancel(chain, args)));

  server.registerTool('prepare_trading_key', {
    title: 'Prepare a trading key permission (sends nothing)',
    description: 'Builds the unsigned setAgent transaction that lets a second key place and cancel orders for an account, always with an end date, or with revoke=true the one that ends it. The key can never deposit, withdraw or move funds. The owner of the account signs this with their own wallet. The new key should be made by the user or their wallet software: never make up a key or ask for one in the chat, only its address is needed here.',
    inputSchema: {
      owner: address.describe('The account that gives the permission and signs.'),
      agent: address.describe('Address of the trading key, a fresh one.'),
      hours: z.number().int().min(1).max(2_160).default(168).describe('How long the permission lasts; 168 is one week.'),
      revoke: z.boolean().default(false).describe('End a running permission instead.'),
    },
    annotations: READ,
  }, (args) => run(() => prepareAgent(chain, args)));

  server.registerTool('signing_status', {
    title: 'Can this server sign?',
    description: 'Says whether the user set up a trading key for this server, which account it trades for, the limits the user set (markets, largest order, orders per hour) and what is left of them. Never shows the key. When signing is off, use prepare_order and let the user sign.',
    inputSchema: {},
    annotations: READ,
  }, () => run(async () => {
    if (signer) return signer.status();
    return {
      signing: 'off',
      why: ctx.signerProblem ?? 'no trading key was set',
      how: 'The user can set a trading key and three limits in the settings of this server; the README explains it. Never ask for the key in the chat.',
    };
  }));

  if (!signer) return;
  const write = (destructive: boolean): ToolAnnotations => ({ readOnlyHint: false, destructiveHint: destructive, idempotentHint: false, openWorldHint: true });
  const { markets, maxOrderMrsn, maxOrdersPerHour } = signer.limits;

  server.registerTool('place_order', {
    title: 'Place an order (signs and sends)',
    description: `Signs an order with the user's trading key, sends it and waits for the result. Same fields and checks as prepare_order, plus the user's limits: markets ${markets.join(', ')}; at most ${maxOrderMrsn} MRSN per order (price times size); at most ${maxOrdersPerHour} orders an hour. An order that breaks a limit is refused: tell the user, do not split it or try another way. Do not repeat a call that answered sent=yes or sent=unknown: check the hash with explain_transaction first.`,
    inputSchema: orderShape,
    annotations: write(true),
  }, (args) => run(() => signer.placeOrder(args)));

  server.registerTool('cancel_order', {
    title: 'Cancel an order (signs and sends)',
    description: "Signs the cancel of one open order with the user's trading key, sends it and waits for the result. Not counted against the hourly limit.",
    inputSchema: { order_id: orderId },
    annotations: write(false),
  }, (args) => run(() => signer.cancelOrder(args)));
}
