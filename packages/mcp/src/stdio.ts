/**
 * `chainpe-mcp`, a stdio MCP server exposing the ChainPe tools (tools.ts) to Claude Desktop or any MCP client.
 * Progress of hire_agent is sent as MCP progress notifications when the client asks for them.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createContext, type McpEnv } from './context.ts';
import { jsonSafe, runTool, TOOLS, type ToolContext, type ToolEvent } from './tools.ts';

export const HELP = `chainpe-mcp: ChainPe MCP server (stdio). Lets an AI hire paid agents on QDay Aevum with a PaymentPolicy session key.

Environment:
  CHAINPE_SESSION_KEY      name of the session key in $CHAINPE_HOME/keys (from 'chainpe policy session create')   (required)
  CHAINPE_KEY_PASSPHRASE   keystore passphrase   (required)
  CHAINPE_NETWORK          default aevum-testnet
  CHAINPE_API_URL          ChainPe API (…/v1); default: the network's hosted API
  CHAINPE_HOME             default ~/.chainpe-aevum

The server never loads an owner key. Every spending limit is enforced by the PaymentPolicy contract.
Tools: ${TOOLS.map((t) => t.name).join(', ')}`;

export function buildServer(ctx: ToolContext) {
  const server = new McpServer({ name: 'chainpe', version: '0.1.0' });
  for (const t of TOOLS) {
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: t.input },
      async (args: unknown, extra: { _meta?: { progressToken?: string | number }; sendNotification?: unknown }) => {
        const token = extra?._meta?.progressToken;
        let n = 0;
        const emit = (e: ToolEvent) => {
          if (token === undefined) return;
          const message =
            e.type === 'step'
              ? e.text
              : e.type === 'policy'
                ? e.sentence
                : e.type === 'tx'
                  ? `${e.kind} tx ${e.url}`
                  : e.type === 'quote'
                    ? `quote ${e.price} tUSD8 (${e.mode})`
                    : 'agent output received';
          void server.server
            .notification({
              method: 'notifications/progress',
              params: { progressToken: token, progress: ++n, message },
            })
            .catch(() => {});
        };
        const r = await runTool(t.name, args, ctx, emit);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(jsonSafe(r.data), null, 2) }],
          ...(r.ok ? {} : { isError: true }),
        };
      },
    );
  }
  return server;
}

export async function main(argv: string[], env: McpEnv = process.env as McpEnv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const ctx = await createContext(env);
  process.stderr.write(`chainpe-mcp: session ${ctx.sessionKey.address} on chain ${ctx.cp.cfg.chainId}\n`);
  await buildServer(ctx).connect(new StdioServerTransport());
  return undefined;
}
