import { existsSync, readFileSync } from 'node:fs';
import { ToolError } from './errors.ts';

/** Facts about a network that a node cannot tell. Everything else is read from the node. */
export type Network = {
  chainId: number;
  name: string;
  testnet: boolean;
  rpcUrl: string;
  wsUrl: string;
  apiUrl: string;
  tradeUrl: string;
  explorerUrl: string;
  docsUrl: string;
  docsTextUrl: string;
  faucetUrl: string;
  faucetClaimMrsn: number;
  faucetLimits: string;
  slotSeconds: number;
  fundingPayments: string;
  /** Shown on top of the facts page. */
  notice?: string;
  /** Used only while the trade API cannot be asked. */
  listedMarkets: number[];
  contracts: Record<string, string>;
};

/** Mainnet of Mersennet. This kit is for the testnet and never signs for it. */
export const MAINNET_CHAIN_ID = 8191;

const dir = new URL('../networks/', import.meta.url);

export function version(): string {
  return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
}

/**
 * The network profile shipped with this package, named by its chain id. Only the
 * endpoints can be changed from outside; the chain id is always the shipped one.
 */
export function loadNetwork(env: Record<string, string | undefined> = process.env): Network {
  const index = JSON.parse(readFileSync(new URL('index.json', dir), 'utf8')) as { default: string };
  const id = env.MERSENNET_NETWORK || index.default;
  const file = new URL(`${id}.json`, dir);
  if (!/^\d+$/.test(id) || !existsSync(file)) {
    throw new ToolError(`unknown network "${id.slice(0, 20)}": this version of mersennet-mcp has no profile for it`);
  }
  const net = JSON.parse(readFileSync(file, 'utf8')) as Network;
  const override = (name: string, current: string) => {
    const v = env[name];
    if (!v) return current;
    if (!/^https?:\/\//.test(v)) throw new ToolError(`${name} must be an http(s) address`);
    return v.replace(/\/$/, '');
  };
  return {
    ...net,
    rpcUrl: override('MERSENNET_RPC_URL', net.rpcUrl),
    apiUrl: override('MERSENNET_API_URL', net.apiUrl),
    docsTextUrl: override('MERSENNET_DOCS_TEXT_URL', net.docsTextUrl),
  };
}
