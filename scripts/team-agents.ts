/**
 * the team's own agent ids, from one generated file (contracts/deployments/team-agents.json, written by
 * scripts/register-team-agents.ts). Ids belong to one identity registry: the file is refused when it names another registry than the
 * deployment file, so an id from an old deployment can never be used on a new one.
 *
 *   npx tsx scripts/team-agents.ts provider     # prints the id (for shell scripts)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getNetwork, readDeploymentFile, requireContract } from '../packages/shared/src/index.ts';

const root = resolve(fileURLToPath(import.meta.url), '../..');
export const TEAM_FILE = join(root, 'contracts/deployments/team-agents.json');

/** provider: smoke services · buyer: owner of the demo mandates · c…h: the market */
export const ROLES = ['provider', 'buyer', 'c', 'd', 'e', 'f', 'g', 'h'] as const;
export type Role = (typeof ROLES)[number];
export interface TeamFile {
  network: string;
  identityRegistry: string;
  agents: Partial<Record<Role, { agentId: string; owner: string; tx?: string }>>;
  generatedBy: string;
}

/** The identity registry of the current deployment file. */
export function currentRegistry(): string {
  const cfg = getNetwork('aevum-testnet', {
    env: {},
    deployment: readDeploymentFile(join(root, 'contracts/deployments/aevum-testnet.json')),
  });
  return requireContract(cfg, 'identityRegistry');
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The team file for `registry`; an empty one when the file is missing or belongs to another registry. */
export function readTeam(registry: string, path = TEAM_FILE): TeamFile {
  const f = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as TeamFile) : null;
  if (f && same(f.identityRegistry, registry)) return f;
  return {
    network: 'aevum-testnet',
    identityRegistry: registry,
    agents: {},
    generatedBy: 'scripts/register-team-agents.ts',
  };
}

export function writeTeam(t: TeamFile, path = TEAM_FILE) {
  writeFileSync(path, JSON.stringify(t, null, 2) + '\n');
}

export function teamAgent(role: Role, registry = currentRegistry(), path = TEAM_FILE): bigint {
  const a = readTeam(registry, path).agents[role];
  if (!a) throw new Error(`no ${role} agent on ${registry}: run scripts/register-team-agents.ts`);
  return BigInt(a.agentId);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const role = process.argv[2] as Role;
  if (!ROLES.includes(role)) throw new Error(`usage: team-agents.ts ${ROLES.join('|')}`);
  console.log(teamAgent(role).toString());
}
