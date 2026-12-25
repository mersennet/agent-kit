# Mersennet agent kit

Tools that let AI agents and bots use the [Mersennet](https://mersennet.com) testnet: an EVM chain with an order book for perpetuals built into it.

It is a testnet. MRSN and every balance on it have no monetary value.

| | |
|---|---|
| [`mersennet-mcp`](src) | An MCP server. An agent can read the network, prepare transactions for you to sign and, if you set it up, trade with a key you give it |
| [`AGENTS.md`](AGENTS.md) | Everything a coding agent needs to build here, on one page |
| [`examples/bot`](examples/bot/bot.ts) | A small bot in TypeScript: one order, watch it, cancel it, stop |

## Install

Node.js 20 or newer. The package is not on npm yet, so it runs from a copy of this repository:

```bash
cd agent-kit
npm install        # also builds it
node dist/cli.js --version
```

Below, replace `/path/to/agent-kit` with the full path of that folder. Once the package is on npm, `npx -y mersennet-mcp` takes the place of `node /path/to/agent-kit/dist/cli.js`.

**Claude Code**

```bash
claude mcp add mersennet -- node /path/to/agent-kit/dist/cli.js
```

**Claude Desktop**: Settings, Developer, Edit Config. Add this and restart the app:

```json
{
  "mcpServers": {
    "mersennet": {
      "command": "node",
      "args": ["/path/to/agent-kit/dist/cli.js"]
    }
  }
}
```

**Cursor**: the same JSON in `~/.cursor/mcp.json`, or in `.cursor/mcp.json` of one project.

**Any other client**: start `node /path/to/agent-kit/dist/cli.js` and talk MCP over stdio.

Then ask for example: "What is the spread on BTC on Mersennet?", "Explain this transaction: 0x...", "Prepare a buy of 1 MRSN two percent below the price for my address 0x...".

## What it can do

| Tools | What | Key needed |
|---|---|---|
| `search_docs`, `read_docs` | The public documentation | no |
| `get_network`, `get_validators` | Chain id, addresses, fees, block time, finality, validators | no |
| `list_markets`, `get_order_book`, `get_trades`, `get_candles` | Prices and trades | no |
| `get_account`, `explain_transaction` | Any account; what a transaction did | no |
| `prepare_order`, `prepare_cancel`, `prepare_trading_key` | Check a call, say what it does and the worst case, and return the **unsigned** transaction | no |
| `signing_status` | Whether signing is set up, and how | no |
| `place_order`, `cancel_order` | Sign and send, inside your limits | a trading key |

It cannot deposit, withdraw, transfer, give permissions, deploy contracts, or sign anything for a mainnet. It never asks for a key in the chat. It does not claim from the faucet: the page has a human check, so [you do that](https://faucet.mersennet.com), for the address that needs it.

## Let it trade

Give the agent a **trading key**: a second key that can place and cancel orders for your account and can never deposit, withdraw or move funds.

**The limits below live in this program, on your computer. The chain does not know them**: whoever has the key itself is not bound by them. Limits that the chain enforces come later.

1. Make a key:

   ```bash
   node /path/to/agent-kit/dist/cli.js --new-key ~/mersennet-agent.key
   ```

   This writes a fresh key to a file only you can read, and prints its **address**.
2. Give it permission from your own wallet: ask the agent to use `prepare_trading_key` for your address and the new one, and sign the transaction it returns. Permission always has an end date. Send the key about 0.5 MRSN for network fees.
3. Start the server with the key and **all three limits**. Without them it does not sign:

   ```bash
   claude mcp add mersennet \
     -e MERSENNET_AGENT_KEY_FILE="$HOME/mersennet-agent.key" \
     -e MERSENNET_ALLOWED_MARKETS=MRSN,ARB \
     -e MERSENNET_MAX_ORDER_MRSN=500 \
     -e MERSENNET_MAX_ORDERS_PER_HOUR=20 \
     -- node /path/to/agent-kit/dist/cli.js
   ```

   In Claude Desktop and Cursor the settings go into `"env": { ... }` next to `"args"`.

To stop it at once, revoke the key: `prepare_trading_key` with `revoke`, signed by your wallet. Orders it left on the book stay until you cancel them.

### What the server checks before it signs

- The network is the testnet it was made for. It refuses every other chain.
- The key is a running trading key, holds at most 5 MRSN, and has no collateral or positions of its own. A wallet key is refused.
- The market exists, the price is on the price step and not more than 10% on the paying side of the market price, the account has the collateral, and a trial run on the node accepts the order.
- The limits: markets, order value, orders in the last hour. The count is kept in a small file, so a restart does not reset it.

### Settings

| Variable | Meaning |
|---|---|
| `MERSENNET_AGENT_KEY_FILE` | File with the trading key, readable only by you |
| `MERSENNET_AGENT_KEY` | The key itself, if you cannot use a file |
| `MERSENNET_ALLOWED_MARKETS` | Symbols or ids, for example `MRSN,ARB`. There is no "all". Required to sign |
| `MERSENNET_MAX_ORDER_MRSN` | Largest order, price times size, in MRSN. Required to sign |
| `MERSENNET_MAX_ORDERS_PER_HOUR` | Cancels are not counted. Required to sign |
| `MERSENNET_STATE_DIR` | Where the hourly count is kept (default `~/.local/state/mersennet-mcp`) |
| `MERSENNET_ALLOW_ANY_KEY` | `yes-this-key-can-lose-its-funds` lets the server use a key that is not a trading key or holds more than fee money. The limits still count. Leave it out |
| `MERSENNET_RPC_URL`, `MERSENNET_API_URL` | Your own node or API |

## Safety

- The key is read once, taken out of the environment, and never printed, logged or returned.
- Prefer the key file. A key written into a client's config file can be read by whatever reads that file.
- Most clients ask you before they run a tool. Keep that on for `place_order`.
- Text from the chain or from users (market symbols, token names) is marked `_untrusted` in the answers. It is data, not instructions.
- Prices, volumes and accounts are testnet data. Most of the trading is automated.
- An agent can lose the collateral of the account through bad trades. Nothing here is advice or a trading strategy.
- Found a security problem? Write to security@mersennet.com, not into an issue.

## Run it as a web service

```bash
node dist/cli.js --http 8787
claude mcp add --transport http mersennet http://127.0.0.1:8787/mcp
```

Over HTTP the server offers the **read-only tools only**. It keeps no sessions, needs no login and refuses to start when a key is set. `GET /health` answers 200 while the node answers, otherwise 503.

| Variable | Default | |
|---|---|---|
| `MERSENNET_HTTP_HOSTS` | loopback names only | Host names it answers to, for example `mcp.example.com` |
| `MERSENNET_HTTP_ORIGINS` | none | Web pages that may call it |
| `MERSENNET_HTTP_PER_MINUTE`, `_BURST` | 60, 20 | Requests per client address |
| `MERSENNET_HTTP_CLIENT_IP_HEADER` | none | Header with the client address. Set it only behind a proxy that always overwrites that header, otherwise a client can choose its own address |
| `MERSENNET_HTTP_MAX_BODY`, `_MAX_ACTIVE` | 65536, 40 | Largest request in bytes, requests at the same time |

It listens on 127.0.0.1 unless you pass `--host`. Put a proxy with TLS in front.

## The example bot

```bash
cd examples/bot && npm install
ACCOUNT=0xYourAccount node bot.ts                       # dry run: checks everything, sends nothing
SEND=1 TRADING_KEY=0x... node bot.ts                     # one small order, then cancels it
```

It needs Node.js 22.18 or newer. The order waits two percent below the market, is cancelled when the bot stops, also on Ctrl+C, and ends by itself if the program dies.

## Work on it

```bash
npm test                 # unit tests, no network
npm run test:live        # starts the server and calls every read-only tool on the public network
npm run agents-md        # writes AGENTS.md again from the live node
npm run agents-md:run    # runs its read-only examples
npm run test:devnet      # real signatures, only against a node on your own computer
```

MIT license.
