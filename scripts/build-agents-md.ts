/**
 * Writes AGENTS.md from templates/AGENTS.md and the live node.
 *
 *   node scripts/build-agents-md.ts            the default network -> AGENTS.md
 *   node scripts/build-agents-md.ts <chain id> another network     -> AGENTS.<chain id>.md
 *   ... --check                                compare instead of writing; exit 1 when the file is out of date
 *
 * MERSENNET_RPC_URL and MERSENNET_API_URL choose which node is asked; the page
 * always shows the public addresses of the network profile.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { ORDERS, ORDERS_ABI, STAKING, STAKING_ABI, parseAddress } from '../src/abi.ts';
import { Chain, type Market } from '../src/chain.ts';
import { loadNetwork } from '../src/network.ts';
import { priceToUsd, toBig } from '../src/units.ts';

const args = process.argv.slice(2);
const check = args.includes('--check');
const wanted = args.find((a) => /^\d+$/.test(a));
const standard = String(loadNetwork({}).chainId);
const id = wanted ?? standard;
const shown = loadNetwork({ MERSENNET_NETWORK: id });
const chain = new Chain(loadNetwork({ ...process.env, MERSENNET_NETWORK: id }));

if ((await chain.chainId()) !== shown.chainId) throw new Error(`the node is not on chain ${shown.chainId}`);
const [height, blockTime, protocol, markets, client, latest, validators] = await Promise.all([
  chain.height(),
  chain.blockTime(),
  chain.protocol(),
  chain.markets(),
  chain.rpc.call<string>('web3_clientVersion'),
  chain.block('latest'),
  chain.rpc.call<any>('mersennet_validatorSet'),
]);
if (height < 100) throw new Error('the chain is too young to read from');
if (protocol.weiPerUnit !== 10n ** 18n) throw new Error('one collateral unit is not one MRSN here: the units part of the template does not fit');

const row = (...cells: unknown[]) => `| ${cells.join(' | ')} |`;
const number = (n: number | bigint) => n.toLocaleString('en-US');
const gwei = (wei: bigint) => `${Number(wei) / 1e9} gwei`;
const usd = (m: Market, p: bigint) => priceToUsd(p, m.priceScale).toLocaleString('en-US', { maximumFractionDigits: 10 });

const GAS: Record<string, string> = {
  placeOrder: '50,000', placeOrderExt: '50,000', cancelOrder: '20,000', depositCollateral: '25,000', withdrawCollateral: '25,000',
  setAgent: '30,000', revokeAgent: '30,000', agentOf: '3,000', liquidate: '150,000', createMarket: '500,000',
};
const NOTE: Record<string, string> = {
  placeOrder: 'Place a limit order',
  placeOrderExt: 'The same with post-only and an end block',
  cancelOrder: 'Cancel an open order of yours',
  depositCollateral: 'Wallet to exchange, whole MRSN',
  withdrawCollateral: 'Exchange to wallet, whole MRSN',
  depositTokenCollateral: 'Collateral in an accepted token, if the network has one',
  withdrawTokenCollateral: 'Take token collateral back',
  getTokenCollateral: 'View',
  getPosition: 'View: position of `from`',
  getCollateral: 'View: collateral of `from`',
  getBestBidAsk: 'View: 0 means that side is empty',
  isLiquidatable: 'View',
  liquidate: 'Close an account that is below its maintenance margin',
  setAgent: 'Give a trading key permission',
  revokeAgent: 'End it',
  agentOf: 'View: whose key is this',
  createMarket: 'Open a new market; costs 100 MRSN',
};

const listed = markets.filter((m) => m.listed).sort((a, b) => a.id - b.id);
const mrsn = listed.find((m) => m.symbol === 'MRSN')!;
const contracts = await Promise.all(
  Object.entries(shown.contracts).map(async ([name, address]) => {
    parseAddress(address);
    return row(name, `\`${address}\``, (await chain.hasCode(address)) ? 'yes' : 'not yet');
  }),
);

const values: Record<string, string> = {
  name: shown.name,
  notice: shown.notice ? `\n> ${shown.notice}\n` : '',
  date: new Date().toISOString().slice(0, 10),
  client: client.replace(/[^\w./+-]/g, ''),
  chainId: String(shown.chainId),
  chainIdHex: `0x${shown.chainId.toString(16)}`,
  rpcUrl: shown.rpcUrl,
  wsUrl: shown.wsUrl,
  apiUrl: shown.apiUrl,
  tradeUrl: shown.tradeUrl,
  explorerUrl: shown.explorerUrl,
  faucetUrl: shown.faucetUrl,
  faucetClaim: number(shown.faucetClaimMrsn),
  faucetLimits: shown.faucetLimits,
  docsUrl: shown.docsUrl,
  docsTextUrl: shown.docsTextUrl,
  // To one digit, so that the page does not change with every measurement.
  blockTime: String(Math.round(blockTime * 10) / 10),
  gasLimit: number(toBig(latest!.gasLimit)),
  baseFee: String(Number(protocol.baseFeeWei) / 1e9),
  minBaseFee: gwei(protocol.minBaseFeeWei),
  orders: ORDERS,
  staking: STAKING,
  priceExample: `115.05 USD on MRSN (scale ${mrsn.priceScale}) is \`${(11505 * mrsn.priceScale) / 100}\``,
  marketRows: listed.map((m) => row(m.id, m.symbol, m.priceScale, m.tick, `${usd(m, m.tick)} USD`)).join('\n'),
  initialMargin: String(protocol.initialMarginBps / 100),
  maintenanceMargin: String(protocol.maintenanceMarginBps / 100),
  tradingFee: protocol.tradingFees
    ? `taker ${protocol.tradingFees.takerBps / 100}%, maker ${protocol.tradingFees.makerBps / 100}% of the order value.`
    : 'none on this network.',
  funding: shown.fundingPayments,
  ordersRows: ORDERS_ABI.map((f) => row(`\`${f.name}(${f.params.map((p) => `${p.type} ${p.name}`).join(', ')})\``, `\`${f.selector}\``, GAS[f.name] ?? '', NOTE[f.name])).join('\n'),
  stakingRows: STAKING_ABI.map((f) => row(`\`${f.name}(${f.params.map((p) => `${p.type} ${p.name}`).join(', ')})\``, `\`${f.selector}\``)).join('\n'),
  unbonding: number(Number(validators.params.unbondingBlocks)),
  contractRows: contracts.join('\n'),
  selPlace: ORDERS_ABI.find((f) => f.name === 'placeOrder')!.selector,
};

const template = readFileSync(new URL('../templates/AGENTS.md', import.meta.url), 'utf8');
const page = template
  .replace(/\{\{(\w+)\}\}/g, (_m, key: string) => {
    const v = values[key];
    if (v === undefined || v === 'undefined' || v === 'NaN') throw new Error(`no value for {{${key}}}`);
    return v;
  })
  .replace(/\n{3,}/g, '\n\n');

const name = id === standard ? 'AGENTS.md' : `AGENTS.${id}.md`;
const out = new URL(`../${name}`, import.meta.url);
if (check) {
  // These move by themselves; everything else has to be the same.
  const still = (s: string) => s.replace(/on \d{4}-\d\d-\d\d \(node [^)]*\)/, '').replace(/about [\d.]+ s|every [\d.]+ s/g, '').replace(/base fee [\d.]+ gwei/, '');
  if (still(readFileSync(out, 'utf8')) !== still(page)) {
    console.error(`${name} is out of date: run node scripts/build-agents-md.ts${id === standard ? '' : ` ${id}`}`);
    process.exit(1);
  }
  console.log(`${name} matches the network`);
} else {
  writeFileSync(out, page);
  console.log(`${name}: ${page.length} characters, block ${height}`);
}
