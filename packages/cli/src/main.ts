#!/usr/bin/env node
/** Entry point of the `chainpe` binary: bundled for npm (scripts/pack-npm.ts) and run through tsx by bin/chainpe.mjs in the repo. */
import { run } from './cli.ts';

process.exitCode = await run(process.argv.slice(2));
