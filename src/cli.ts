#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ToolError } from './errors.ts';
import { createHttpServer, httpOptions } from './http.ts';
import { loadNetwork, version } from './network.ts';
import { buildServer, createContext } from './server.ts';
import { Signer, keyIsSet } from './signer.ts';

const HELP = `mersennet-mcp ${version()}: MCP server for the Mersennet testnet

  mersennet-mcp                      over stdio, for a client on this computer
  mersennet-mcp --http [port]        read-only tools over streamable HTTP (default port 8787)
      --host <address>               address to listen on (default 127.0.0.1)
  mersennet-mcp --version | --help

Settings are environment variables; the README lists them.
`;

function fail(message: string): never {
  process.stderr.write(`mersennet-mcp: ${message}\n`);
  process.exit(2);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) return void process.stdout.write(HELP);
  if (args.includes('--version')) return void process.stdout.write(`${version()}\n`);
  let port: number | null = null;
  let host = '127.0.0.1';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--http') {
      port = 8787;
      if (/^\d+$/.test(args[i + 1] ?? '')) port = Number(args[++i]);
    } else if (args[i] === '--host' && args[i + 1]) host = args[++i]!;
    else fail(`unknown option ${args[i]}\n\n${HELP}`);
  }
  const net = loadNetwork();

  if (port !== null) {
    if (keyIsSet()) fail('a key is set. The HTTP server never signs: unset MERSENNET_AGENT_KEY and MERSENNET_AGENT_KEY_FILE');
    const server = createHttpServer(createContext(net, 'read'), httpOptions());
    server.on('error', (e) => fail(e.message));
    server.listen(port, host, () => process.stderr.write(`mersennet-mcp ${version()}: http://${host}:${(server.address() as { port: number }).port}/mcp for chain ${net.chainId}\n`));
    const stop = () => {
      server.close(() => process.exit(0));
      server.closeIdleConnections();
      setTimeout(() => process.exit(0), 5_000).unref();
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    return;
  }

  const ctx = createContext(net, 'local');
  if (keyIsSet()) {
    try {
      ctx.signer = new Signer(ctx.chain);
      process.stderr.write(`mersennet-mcp: signing is set up for ${ctx.signer.address} on chain ${net.chainId}\n`);
    } catch (e) {
      // The read tools stay useful, and signing_status tells the user what is missing.
      delete process.env.MERSENNET_AGENT_KEY;
      ctx.signerProblem = e instanceof ToolError ? [e.message, e.hint].filter(Boolean).join('. ') : 'signing is off: the key could not be loaded';
      process.stderr.write(`mersennet-mcp: ${ctx.signerProblem}\n`);
    }
  }
  await buildServer(ctx).connect(new StdioServerTransport());
}

main().catch((e: unknown) => fail(e instanceof ToolError ? [e.message, e.hint].filter(Boolean).join('. ') : (e as Error).message));
