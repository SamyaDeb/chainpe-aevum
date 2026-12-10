/**
 * an automated MCP client drives the real `chainpe-mcp` stdio server on Aevum: mandate_status → find_agents → check_trust →
 * hire_agent (quote) → hire_agent (confirm, with --send). Config comes from the same env vars as the Claude Desktop entry.
 *   CHAINPE_API_URL=… CHAINPE_SESSION_KEY=… CHAINPE_KEY_PASSPHRASE=… CHAINPE_API_KEY=… npx tsx scripts/mcp-hire.ts [--send]
 *     [--query weather --input Paris --max 0.01]   (defaults: the summarize demo)
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k, v]) => v !== undefined && (k === 'PATH' || k === 'HOME' || k.startsWith('CHAINPE_')),
  ),
) as Record<string, string>;
const client = new Client({ name: 'mcp-hire', version: '1' });
await client.connect(
  new StdioClientTransport({
    command: 'node',
    args: [resolve(root, 'packages/mcp/bin/chainpe-mcp.mjs')],
    env,
    stderr: 'inherit',
  }),
);
const opt = (n: string, d: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : d;
};
const query = opt('query', 'summarize');
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  console.log(`\n${name} ${JSON.stringify(args)}${r.isError ? ' → ERROR' : ''}\n${text}`);
  return JSON.parse(text) as Record<string, unknown>;
};
try {
  await call('mandate_status');
  const f = await call('find_agents', { query, limit: 3 });
  const s = (f.services as Array<{ serviceId: string; agentId: string; price: string }>)[0]!;
  await call('check_trust', { agentId: s.agentId, amount: s.price });
  const job = {
    serviceId: s.serviceId,
    input: opt('input', 'Aevum is an EVM testnet by QDay. It settles in tUSD8. Agents on it can be paid per request.'),
    maxPrice: opt('max', '0.05'),
  };
  await call('hire_agent', job);
  if (process.argv.includes('--send')) await call('hire_agent', { ...job, confirm: true });
} finally {
  await client.close();
}
