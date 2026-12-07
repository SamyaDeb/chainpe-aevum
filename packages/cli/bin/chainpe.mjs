#!/usr/bin/env node
// chainpe / chainpe-aevum in the repo: runs the TypeScript sources through tsx. The npm package has a bundle instead (scripts/pack-npm.ts).
import { register } from 'tsx/esm/api';
register();
await import('../src/main.ts');
