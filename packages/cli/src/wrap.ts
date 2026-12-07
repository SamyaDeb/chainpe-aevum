/**
 * `chainpe wrap <url>`: turn an HTTP API into a paid agent in one command.
 * key → gas check → API sign-in → agent (ERC-8004) → service → 402 proxy. Every step looks at what already exists first (keystore,
 * chain, $CHAINPE_HOME/config.json), so running the same command again after an error, or the next day, continues where it stopped
 * and sends nothing it does not have to. `--dry-run` prints the plan: no key is created, nothing is signed, sent or saved.
 */
import { createServer } from 'node:net';
import { encodeAbiParameters, isHex, keccak256, toBytes } from 'viem';
import type { ChainPe, ServiceInput, ServiceOnChain } from '@chainpe-aevum/sdk';
import {
  ChainPeError,
  fromAtomic,
  identityRegistryAbi,
  isLoopbackUrl,
  requireContract,
  toAtomic,
  type Address,
  type Hex32,
  type PaymentMode,
} from '@chainpe-aevum/shared';
import { durationS, type Context, type WrapRecord } from './context.ts';
import { mintApiKey } from './login.ts';
import { CliError } from './output.ts';
import { startProxy } from './proxy.ts';

export interface WrapFlags {
  publicUrl?: string;
  name?: string;
  price?: string;
  category?: string;
  description?: string;
  agentName?: string;
  agent?: string;
  mode?: string;
  completion?: string;
  review?: string;
  port: string;
  host: string;
  dryRun?: boolean;
}

/** What tests replace. */
export interface WrapDeps {
  sdk(ctx: Context, withAccount: boolean): ChainPe;
  mintApiKey: typeof mintApiKey;
  startProxy: typeof startProxy;
  portFree(port: number, host: string): Promise<boolean>;
  /** does an unpaid call to the public address come back as this proxy's 402? */
  reaches(endpoint: string): Promise<boolean>;
}

export const wrapDeps: WrapDeps = {
  sdk: (ctx, withAccount) => ctx.sdk({ withAccount }),
  mintApiKey,
  startProxy,
  portFree: (port, host) =>
    new Promise((resolve) => {
      const s = createServer();
      s.once('error', () => resolve(false));
      s.listen(port, host, () => s.close(() => resolve(true)));
    }),
  reaches: (endpoint) =>
    fetch(endpoint, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }).then(
      (r) => r.status === 402,
      () => false,
    ),
};

// ------------------------------------------------------------------ service documents (also used by `service publish`)

export function parseModes(mode: string): PaymentMode[] {
  if (mode === 'both') return ['escrow', 'direct'];
  if (mode === 'direct' || mode === 'escrow') return [mode];
  throw new CliError('VALIDATION_ERROR', '--mode escrow|direct|both');
}

export function serviceMetadata(s: {
  name: string;
  category: string;
  title?: string;
  description?: string;
  completionWindowS: number;
  price: bigint;
  modes: PaymentMode[];
  validator?: string;
}) {
  return {
    schema: 'chainpe.service.v1',
    name: s.name,
    category: s.category,
    title: s.title ?? s.name,
    description: s.description ?? s.name,
    sla: { completionWindowS: s.completionWindowS },
    pricing: { token: 'tUSD8', amountAtomic: s.price.toString(), display: `${fromAtomic(s.price)} tUSD8` },
    paymentModes: s.modes,
    ...(s.validator ? { validator: s.validator } : {}),
  };
}

// ------------------------------------------------------------------ checks on what the person typed

const bad = (m: string) => new CliError('VALIDATION_ERROR', m);

function parseUrl(v: string, what: string): URL {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw bad(`${what} "${v}" is not a web address; it must look like https://my-api.example/path`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw bad(`${what} must start with https:// or http://`);
  // the endpoint is public and permanent on chain, and credentials belong in the API's own config
  if (u.username || u.password || u.search || u.hash)
    throw bad(`${what} must not contain a user name, password, "?" or "#": this address is published on chain`);
  return u;
}

/** The address buyers call: the public address plus the path of the wrapped URL (the proxy forwards the path unchanged). */
export function publicEndpoint(publicUrl: string, target: URL, local: boolean): string {
  const u = parseUrl(publicUrl, '--public-url');
  if (u.origin === target.origin)
    throw bad(
      '--public-url is the address of your API itself, so buyers would skip the payment. It must lead to the ChainPe proxy (see --port)',
    );
  if (!local && u.protocol !== 'https:') throw bad('--public-url must start with https://');
  if (!local && isLoopbackUrl(u.href))
    throw bad('--public-url points at this computer only. Buyers need an address they can reach from the internet');
  const base = u.pathname.replace(/\/+$/, '');
  const path = target.pathname.replace(/\/+$/, '');
  const endpoint = `${u.origin}${base.endsWith(path) ? base : base + path}`;
  if (toBytes(endpoint).length > 256) throw bad('--public-url is too long (256 characters at most)');
  return endpoint;
}

const SLUG = { name: /^[a-z0-9-]{1,64}$/, category: /^[a-z0-9-]{1,32}$/ };

function slug(v: string, what: 'name' | 'category'): string {
  if (!SLUG[what].test(v))
    throw bad(`the ${what} "${v}" may contain only a-z, 0-9 and "-" (${what === 'name' ? 64 : 32} characters at most)`);
  return v;
}

/** https://api.example.com/v1/summarize → "summarize"; https://example.com → "example-com"; a local address → "my-api". */
export function defaultName(target: URL): string {
  const last = target.pathname.split('/').filter(Boolean).pop();
  const raw = last ?? (isLoopbackUrl(target.href) ? 'my-api' : target.hostname);
  const s = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s || 'my-api';
}

function parsePrice(v: string): bigint {
  const p = toAtomic(v);
  if (p === 0n) throw bad('the price must be more than 0');
  return p;
}

export const computeServiceId = (agentId: bigint, name: string): Hex32 =>
  keccak256(
    encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes32' }], [agentId, keccak256(toBytes(name))]),
  ) as Hex32;

// ------------------------------------------------------------------ what exists already

async function ownerOf(cp: ChainPe, agentId: bigint): Promise<string | undefined> {
  try {
    return (await cp.publicClient.readContract({
      address: requireContract(cp.cfg, 'identityRegistry'),
      abi: identityRegistryAbi,
      functionName: 'ownerOf',
      args: [agentId],
    })) as string;
  } catch (e) {
    if (e instanceof Error && /revert|ERC721NonexistentToken/i.test(e.message)) return undefined; // no such agent
    throw new CliError('RPC_ERROR', `cannot read the chain at ${cp.cfg.rpcUrl}; try again in a moment`, 2);
  }
}

/** --agent, else the saved default when this key owns it, else the agent the index knows for this key. */
async function findAgent(ctx: Context, cp: ChainPe, address: string, flag?: string): Promise<bigint | undefined> {
  const owns = async (id: bigint) => (await ownerOf(cp, id))?.toLowerCase() === address.toLowerCase();
  if (flag !== undefined) {
    if (!/^\d{1,78}$/.test(flag)) throw bad('--agent must be an agent number');
    if (!(await owns(BigInt(flag)))) throw bad(`agent #${flag} does not belong to your key ${address}`);
    return BigInt(flag);
  }
  const saved = ctx.config().agentId;
  if (saved && (await owns(BigInt(saved)))) return BigInt(saved);
  const found = (await cp.requireApi().get<{ data: Array<{ agentId: string }> }>(`/agents?owner=${address}`)).data;
  if (found.length > 1)
    throw bad(
      `your key owns several agents (${found.map((a) => `#${a.agentId}`).join(', ')}): choose one with --agent`,
    );
  return found[0] ? BigInt(found[0].agentId) : undefined;
}

/**
 * Registration takes two transactions: the agent number is only known after the first, so the first card names agent 0. True when the
 * second one never happened. Only cards stored by this API are read; a card hosted elsewhere is the owner's business.
 */
async function cardUnfinished(cp: ChainPe, agentId: bigint): Promise<boolean> {
  const uri = (await cp.publicClient.readContract({
    address: requireContract(cp.cfg, 'identityRegistry'),
    abi: identityRegistryAbi,
    functionName: 'tokenURI',
    args: [agentId],
  })) as string;
  const hash = /\/evidence\/(0x[0-9a-fA-F]{64})$/.exec(uri)?.[1];
  if (agentId === 0n || !hash || !isHex(hash)) return false;
  const doc = await cp
    .requireApi()
    .get<{ registrations?: Array<{ agentId: number }> }>(`/evidence/${hash}`)
    .catch(() => null);
  return !!doc?.registrations?.length && doc.registrations.every((r) => r.agentId === 0);
}

// ------------------------------------------------------------------ the command

export interface WrapStep {
  step: 'key' | 'sign-in' | 'agent' | 'card' | 'service' | 'proxy';
  action: 'create' | 'update' | 'reuse' | 'start';
  /** sends a transaction (a little tQDAY gas) */
  tx: boolean;
  text: string;
}

export async function wrapApi(ctx: Context, url: string, f: WrapFlags, deps: WrapDeps) {
  const { io } = ctx;
  const ask = f.dryRun ? undefined : io.ask?.bind(io);
  const target = parseUrl(url, 'the API address');
  const cfg = ctx.cfg();
  const local = cfg.id === 'local';
  if (!/^\d{1,5}$/.test(f.port) || parseInt(f.port, 10) < 1 || parseInt(f.port, 10) > 65_535)
    throw bad('--port must be 1..65535');
  const port = parseInt(f.port, 10);
  // before any question or transaction
  if (!f.dryRun && !(await deps.portFree(port, f.host)))
    throw new CliError('PORT_IN_USE', `port ${port} is already used on this computer: pass another --port`);
  const apiUrl = ctx.apiUrl();
  if (!apiUrl) throw bad('wrap needs the ChainPe API (--api or CHAINPE_API_URL)');
  const wrapKey = `${cfg.id} ${target.href}`;
  const saved = ctx.config().wraps?.[wrapKey];
  const tunnelHint = `it must lead to the proxy on port ${port} of this computer, e.g. through a tunnel or your web server`;

  // 1. what exists
  const address = ctx.address();
  const reader = address ? deps.sdk(ctx, false) : undefined;
  const agentId = reader ? await findAgent(ctx, reader, address!, f.agent) : undefined;
  if (f.agent !== undefined && agentId === undefined) throw bad('--agent needs the key that owns the agent (--key)');
  const finishCard = agentId !== undefined && (await cardUnfinished(reader!, agentId));

  // 2. the service: flags, then what was published before, then questions
  const missing: string[] = [];
  const need = async (flag: string, value: string | undefined, question: string, fallback?: string) => {
    if (value !== undefined) return value;
    const a = ask ? await ask(question, fallback ? { default: fallback } : {}) : fallback;
    if (a) return a;
    missing.push(flag);
    return undefined;
  };
  const name = slug(
    (await need('--name', f.name ?? saved?.name, 'Short name of the service (a-z, 0-9, -)', defaultName(target)))!,
    'name',
  );
  const onchain =
    agentId !== undefined ? await reader!.services.getOnChain(computeServiceId(agentId, name)) : undefined;
  const existing: ServiceOnChain | undefined = onchain?.name ? onchain : undefined;

  const flagPrice = f.price !== undefined ? parsePrice(f.price) : undefined;
  const flagModes = f.mode !== undefined ? parseModes(f.mode) : undefined;
  let price = flagPrice ?? existing?.price;
  if (price === undefined) {
    const v = await need('--price', undefined, 'Price per call in tUSD8 (for example 0.01)');
    if (v !== undefined) price = parsePrice(v);
  }
  const describe = async () => {
    const category = await need(
      '--category',
      f.category ?? saved?.category,
      'Category (for example research, translation, data)',
    );
    const description =
      f.description ??
      saved?.description ??
      (ask ? await ask('One sentence about what it does', { default: `${name} API` }) : `${name} API`);
    return { ...(category ? { category: slug(category, 'category') } : {}), description };
  };
  let publicUrl = f.publicUrl;
  if (publicUrl === undefined && !existing)
    publicUrl = await need('--public-url', undefined, `Public https address buyers will call (${tunnelHint})`);
  const endpoint = publicUrl !== undefined ? publicEndpoint(publicUrl, target, local) : existing?.endpoint;

  const changes: string[] = [];
  if (existing) {
    if (price !== existing.price) changes.push(`price ${fromAtomic(existing.price)} → ${fromAtomic(price!)} tUSD8`);
    if (endpoint !== existing.endpoint) changes.push(`address ${existing.endpoint} → ${endpoint}`);
    if (f.category !== undefined && keccak256(toBytes(slug(f.category, 'category'))) !== existing.category)
      changes.push(`category → ${f.category}`);
    if (flagModes && modeBits(flagModes) !== existing.modes) changes.push(`payment mode → ${f.mode}`);
    if (f.completion && durationS(f.completion) !== existing.completionWindow)
      changes.push(`completion window → ${f.completion}`);
    if (f.review && durationS(f.review) !== existing.reviewWindow) changes.push(`review window → ${f.review}`);
    if (f.description !== undefined && f.description !== saved?.description) changes.push('description');
  }
  let doc: { category?: string; description: string } | undefined;
  if (!existing) doc = await describe();
  else if (changes.length > 0) {
    // the chain stores only the category's hash: the slug comes from the flag, the last run or the index
    const indexed = (await reader!.services.get(computeServiceId(agentId!, name)).catch(() => ({}))) as {
      category?: string | null;
    };
    const known = f.category ?? saved?.category ?? indexed.category ?? undefined;
    doc = {
      ...(known ? { category: known } : await describe()),
      description: f.description ?? saved?.description ?? `${name} API`,
    };
  }

  // 3. the plan
  const agentName = f.agentName ?? name;
  const show = (v: string | undefined, flag: string) => v ?? `[your ${flag}]`;
  const needsSignIn = !ctx.apiKey();
  const priceText = show(price !== undefined ? `${fromAtomic(price)} tUSD8` : undefined, '--price');
  const steps: WrapStep[] = [
    address
      ? { step: 'key', action: 'reuse', tx: false, text: `use your key "${ctx.keyName()}" (${address})` }
      : { step: 'key', action: 'create', tx: false, text: `create the key "${ctx.keyName()}" (encrypted, stays here)` },
    needsSignIn
      ? { step: 'sign-in', action: 'create', tx: false, text: `sign in to the ChainPe API at ${apiUrl} (free)` }
      : { step: 'sign-in', action: 'reuse', tx: false, text: `already signed in to ${apiUrl}` },
    agentId === undefined
      ? { step: 'agent', action: 'create', tx: true, text: `register the agent "${agentName}" (2 transactions)` }
      : { step: 'agent', action: 'reuse', tx: false, text: `use your agent #${agentId}` },
    ...(finishCard
      ? [{ step: 'card', action: 'update', tx: true, text: `finish the public card of agent #${agentId}` } as const]
      : []),
    !existing
      ? {
          step: 'service',
          action: 'create',
          tx: true,
          text: `publish "${name}": ${priceText} per call, category ${show(doc!.category, '--category')}, at ${show(endpoint, '--public-url')}`,
        }
      : changes.length > 0 || !existing.active
        ? {
            step: 'service',
            action: 'update',
            tx: true,
            text: `update "${name}": ${[...changes, ...(existing.active ? [] : ['switch it on again'])].join(', ')}`,
          }
        : { step: 'service', action: 'reuse', tx: false, text: `use the published service "${name}" (${priceText})` },
    {
      step: 'proxy',
      action: 'start',
      tx: false,
      text: `start the payment proxy on ${f.host}:${port} in front of ${target.href}`,
    },
  ];
  const reach = `IMPORTANT: ${show(endpoint, '--public-url')} must lead to the proxy on port ${port} of this computer (a tunnel, or your web server). If it does not, nobody can buy.`;
  const planText = steps.map((s, i) => `${i + 1}. ${s.text}`).join('\n');
  const data = {
    target: target.href,
    network: cfg.id,
    apiUrl,
    address: address ?? null,
    agentId: agentId?.toString() ?? null,
    service: {
      name,
      serviceId: agentId !== undefined ? computeServiceId(agentId, name) : null,
      priceAtomic: price?.toString() ?? null,
      endpoint: endpoint ?? null,
    },
    steps,
    missing,
  };
  if (f.dryRun) {
    const todo = missing.length > 0 ? `\nStill needed: ${missing.join(', ')} (you are asked when you run it).` : '';
    return {
      data: { dryRun: true, ...data },
      text: `Dry run on ${cfg.displayName}: nothing was created, signed or sent. This is what would happen:\n${planText}\n${reach}${todo}`,
      proxy: undefined,
    };
  }
  if (missing.length > 0) throw bad(`please also pass ${missing.join(', ')} (see 'chainpe wrap --help')`);

  // 4. go
  const sends = steps.some((s) => s.tx);
  if (sends && !ctx.opts.yes) {
    const question = `${planText}\nThis sends transactions on ${cfg.displayName} (a little ${cfg.nativeCurrency.symbol} for gas). Continue? (yes/no)`;
    const a = ask ? (await ask(question, { default: 'yes' })).toLowerCase() : undefined;
    if (a === undefined)
      throw new CliError('CONFIRMATION_REQUIRED', `this sends transactions: pass --yes, or look first with --dry-run`);
    if (a !== 'yes' && a !== 'y') throw new CliError('CANCELLED', 'nothing was sent');
  }
  await ctx.ensurePassphrase({ create: !address });
  if (!address) io.err(`✓ created key "${ctx.keyName()}": ${ctx.createKey(ctx.keyName())}`);
  const account = ctx.account();
  ctx.saveConfig({ ...ctx.config(), network: cfg.id, key: ctx.keyName() });
  if (sends) {
    const gas = await deps.sdk(ctx, false).publicClient.getBalance({ address: account.address });
    if (gas === 0n) {
      io.err(`Your address is ${account.address}`);
      throw new ChainPeError('NO_GAS', 'this key has no tQDAY for gas');
    }
  }
  if (needsSignIn) {
    ctx.credentials.set(apiUrl, account.address, await deps.mintApiKey({ apiUrl, account, chainId: cfg.chainId }));
    io.err(`✓ signed in to ${apiUrl}`);
  }
  const cp = deps.sdk(ctx, true);
  await cp.init();
  cp.agentId = agentId; // not a saved default that belongs to another key
  const card = { name: agentName, description: doc?.description ?? `${name} API`, endpoint: endpoint! };
  const remember = (id: bigint) => ctx.saveConfig({ ...ctx.config(), agentId: id.toString() });
  let id = agentId;
  try {
    if (id === undefined) {
      try {
        const r = await cp.agents.register(card);
        id = r.agentId;
        io.err(`✓ registered agent #${id} · tx ${r.txHash}`);
      } finally {
        // the first transaction may have worked when the second did not: the next run then only finishes the card
        if (cp.agentId !== undefined) remember(cp.agentId);
      }
    } else {
      remember(id);
      if (finishCard) io.err(`✓ finished the agent's card · tx ${(await cp.agents.updateCard(id, card)).txHash}`);
    }
    if (doc) {
      const record: WrapRecord = { name, category: doc.category!, description: doc.description };
      ctx.saveConfig({ ...ctx.config(), wraps: { ...ctx.config().wraps, [wrapKey]: record } });
      const modes = flagModes ?? (existing ? modesOf(existing.modes) : (['escrow'] as PaymentMode[]));
      const completionWindowS = f.completion ? durationS(f.completion) : (existing?.completionWindow ?? 600);
      const validator =
        existing && !/^0x0{40}$/.test(existing.requiredValidator) ? existing.requiredValidator : undefined;
      const input: ServiceInput = {
        name,
        price: price!,
        category: doc.category!,
        modes,
        endpoint: endpoint!,
        completionWindowS,
        reviewWindowS: f.review ? durationS(f.review) : (existing?.reviewWindow ?? 120),
        ...(validator ? { validator: validator as Address, minValidationScore: existing!.minValidationScore } : {}),
        metadata: serviceMetadata({
          ...record,
          completionWindowS,
          price: price!,
          modes,
          ...(validator ? { validator } : {}),
        }),
      };
      if (!existing) io.err(`✓ published "${name}" · tx ${(await cp.services.publish(input, id)).txHash}`);
      else io.err(`✓ updated "${name}" · tx ${await cp.services.update(computeServiceId(id, name), input)}`);
    }
    if (existing && !existing.active)
      io.err(`✓ switched "${name}" on · tx ${await cp.services.setActive(computeServiceId(id, name), true)}`);
  } catch (e) {
    if (e instanceof Error && /insufficient funds|exceeds the balance/i.test(e.message)) {
      io.err(`Your address is ${account.address}`);
      throw new ChainPeError('NO_GAS', 'this key has not enough tQDAY for gas');
    }
    io.err('This did not finish. Run the same command again: it continues where it stopped.');
    throw e;
  }
  const serviceId = computeServiceId(id, name);
  const proxy = await deps.startProxy({ ctx, cp, target: target.href, serviceId, port, host: f.host });
  const reachable = await deps.reaches(endpoint!);
  const text = [
    `✓ Your API is for sale: "${name}", ${fromAtomic(price!)} tUSD8 per call, agent #${id}`,
    `  buyers call  ${endpoint}`,
    `  proxy        ${proxy.url} → ${target.href}`,
    `  service id   ${serviceId}`,
    reachable
      ? `✓ ${endpoint} leads to this proxy.`
      : `! ${endpoint} does not answer with this proxy's payment request yet.\n${reach}\n  Another address? Stop this and run: chainpe wrap ${url} --public-url <https address>`,
    `Keep this running: the API is sold only while the proxy runs. Stop with Ctrl-C; the same command starts it again.`,
  ].join('\n');
  return {
    data: {
      dryRun: false,
      ...data,
      address: account.address,
      agentId: id.toString(),
      service: { ...data.service, serviceId },
      proxyUrl: proxy.url,
      publicUrlReachesProxy: reachable,
    },
    text,
    proxy,
  };
}

const modeBits = (m: PaymentMode[]) => (m.includes('direct') ? 1 : 0) | (m.includes('escrow') ? 2 : 0);
const modesOf = (bits: number): PaymentMode[] => [
  ...((bits & 2) !== 0 ? (['escrow'] as const) : []),
  ...((bits & 1) !== 0 ? (['direct'] as const) : []),
];
