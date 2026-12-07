#!/usr/bin/env node
/** Entry point of the `chainpe-mcp` binary: bundled for npm (scripts/pack-npm.ts) and run through tsx by bin/chainpe-mcp.mjs in the repo. */
import { main } from './stdio.ts';

try {
  const code = await main(process.argv.slice(2));
  if (code !== undefined) process.exitCode = code;
} catch (e) {
  process.stderr.write(`chainpe-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
}
