import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readTeam, teamAgent, writeTeam } from '../team-agents.ts';

const A = `0x${'a'.repeat(40)}`;
const B = `0x${'b'.repeat(40)}`;

it('team agent ids are valid only for the registry they were registered in', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'team-')), 'team.json');
  expect(() => teamAgent('c', A, path)).toThrow(/register-team-agents/); // no file yet
  const t = readTeam(A, path);
  t.agents.c = { agentId: '1850', owner: B };
  writeTeam(t, path);
  expect(teamAgent('c', A.toUpperCase().replace('0X', '0x'), path)).toBe(1850n);
  expect(() => teamAgent('d', A, path)).toThrow(/no d agent/);
  expect(() => teamAgent('c', B, path)).toThrow(/no c agent/); // a new deployment never reuses old ids
  expect(readTeam(B, path).agents).toEqual({});
});
