/**
 * `chainpe` commands: init, keys, doctor, faucet, agent register/inspect/wallet set, service
 * publish/list, discover, pay, history, request status/confirm/dispute, start (proxy), trust show / trust commit,
 * login / logout / wrap,
 * admin dispute list/show/resolve.
 * `--json` output is stable:
 * `{ ok: true, data }` or `{ ok: false, error: { code, message } }`. Private keys are never printed.
 */
import { Command, CommanderError } from 'commander';
import { BaseError, ContractFunctionRevertedError, formatEther, type Hex } from 'viem';
import {
  ChainPeError,
  checkChain,
  fiatTokenAbi,
  fromAtomic,
  paymentToken,
  requireContract,
  toAtomic,
  trustScoreRegistryAbi,
  type Hex32,
  type PaymentMode,
} from '@chainpe-aevum/shared';
import { Context, durationS, type GlobalOpts } from './context.ts';
import { CliError, codeOf, exitCodeOf, jsonText, sentence, type Io } from './output.ts';
import { registerAdmin } from './admin.ts';
import { registerM5, sessionAccount } from './m5.ts';
import { mintApiKey } from './login.ts';
import { terminalAsk } from './prompt.ts';
import { startProxy } from './proxy.ts';
import { colorOn, header, paint, paintError, proxyLine, wordmark } from './style.ts';
import { parseModes, serviceMetadata, wrapApi, wrapDeps, type WrapDeps, type WrapFlags } from './wrap.ts';

/** Set by the npm build (scripts/pack-npm.ts); the workspace package has no release version. */
declare const __CHAINPE_VERSION__: string | undefined;
const VERSION = typeof __CHAINPE_VERSION__ === 'undefined' ? '0.0.0-dev' : __CHAINPE_VERSION__;

type Action = (ctx: Context, ...args: never[]) => Promise<{ data: unknown; text: string }>;

export interface RunOptions {
  env?: Record<string, string | undefined>;
  io?: Io;
  /** `start` keeps running: the proxy handle is returned here instead of blocking (tests) */
  onProxy?: (p: Awaited<ReturnType<typeof startProxy>>) => void;
  /** `wrap`: fakes for the chain, the API and the proxy (tests) */
  wrapDeps?: Partial<WrapDeps>;
}

const SPEND_CONFIRM_LIMIT = toAtomic('1');

export async function run(argv: string[], o: RunOptions = {}): Promise<number> {
  const env = o.env ?? process.env;
  const io: Io = o.io ?? {
    out: (s) => process.stdout.write(s + '\n'),
    err: (s) => process.stderr.write(s + '\n'),
    ...(process.stdin.isTTY && process.stderr.isTTY ? { ask: terminalAsk() } : {}),
  };
  let exit = 0;
  const program = new Command('chainpe')
    .description('ChainPe on QDay Aevum: paid, trusted AI agents (testnet)')
    .option('-n, --network <id>', 'aevum-testnet | aevum | local')
    .option('--api <url>', "ChainPe API base URL (…/v1); default: the network's hosted API")
    .option('--key <name>', 'keystore key name')
    .option('--json', 'machine output')
    .option('-y, --yes', 'skip confirmations (never for spending above 1 tUSD8 without --yes-spend)')
    .option('--yes-spend', 'allow spending without a prompt')
    .option('-v, --verbose', 'more output')
    .version(VERSION, '--version', 'print the version')
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.out(s.trimEnd()), writeErr: (s) => io.err(s.trimEnd()) });

  const wrap =
    (fn: Action) =>
    async (...args: unknown[]) => {
      const opts = program.opts<GlobalOpts>();
      // --json: a program is reading, never ask
      const ctx = new Context(env, opts.json ? { out: io.out, err: io.err } : io, opts);
      // people at a terminal get the wordmark and colour; programs, pipes and tests get the plain text
      const color = colorOn(env, !o.io && process.stdout.isTTY, opts.json);
      if (color) {
        const name = (args[args.length - 1] as Command | undefined)?.name?.() ?? '';
        const network = (() => {
          try {
            return ctx.cfg().displayName;
          } catch {
            return 'ChainPe';
          }
        })();
        io.out(['init', 'start', 'wrap'].includes(name) ? wordmark(network) : header(network));
      }
      try {
        const r = await fn(ctx, ...(args as never[]));
        if (opts.json) io.out(jsonText({ ok: true, data: r.data }));
        else io.out(color ? paint(r.text) + '\n' : r.text);
      } catch (e) {
        exit = exitCodeOf(e);
        const ctxInfo = (() => {
          try {
            const c = ctx.cfg();
            return { faucetUrl: c.faucetUrl, rpcUrl: c.rpcUrl };
          } catch {
            return {};
          }
        })();
        if (opts.json)
          io.out(
            jsonText({
              ok: false,
              error: { code: codeOf(e), message: e instanceof Error ? e.message.split('\n')[0] : String(e) },
            }),
          );
        else io.err(color ? paintError(sentence(e, ctxInfo)) : sentence(e, ctxInfo));
        if (opts.verbose && exit === 3 && e instanceof Error) io.err(e.stack ?? '');
      }
    };

  // ---------------------------------------------------------------- init / keys / doctor / faucet
  program
    .command('init')
    .description('create a key (encrypted keystore), save config, check the chain, show balances and the faucet link')
    .action(
      wrap(async (ctx) => {
        const name = ctx.keyName();
        const existing = ctx.keys.list().find((k) => k.name === name);
        if (!existing) await ctx.ensurePassphrase({ create: true });
        const address = existing?.address ?? ctx.createKey(name);
        const apiUrl = ctx.opts.api ?? ctx.env.CHAINPE_API_URL; // only an explicit choice is saved, not the network default
        const cfg = ctx.cfg();
        ctx.saveConfig({
          ...ctx.config(),
          network: cfg.id,
          key: name,
          ...(apiUrl ? { apiUrl } : {}),
        });
        const cp = ctx.sdk({ withAccount: false });
        const chain = await checkChain(cfg, cp.publicClient);
        const token = paymentToken(cfg);
        const [gas, usd] = await Promise.all([
          cp.publicClient.getBalance({ address: address as `0x${string}` }),
          cp.publicClient.readContract({
            address: token.address,
            abi: fiatTokenAbi,
            functionName: 'balanceOf',
            args: [address],
          }) as Promise<bigint>,
        ]);
        const data = {
          address,
          key: name,
          created: !existing,
          network: cfg.id,
          chainId: cfg.chainId,
          chainOk: chain.ok,
          balances: { native: formatEther(gas), tUSD8: fromAtomic(usd) },
          faucetUrl: cfg.faucetUrl || null,
        };
        const lines = [
          `${existing ? 'Using' : 'Created'} key "${name}" (encrypted keystore): ${address}`,
          `Network ${cfg.displayName} (chain ${cfg.chainId}): ${chain.ok ? 'checks passed' : 'CHECKS FAILED'}`,
          `Balances: ${formatEther(gas)} ${cfg.nativeCurrency.symbol}, ${fromAtomic(usd)} tUSD8`,
        ];
        if (cfg.faucetUrl) lines.push(`Faucet: ${cfg.faucetUrl}`);
        if (!chain.ok)
          throw new ChainPeError(
            'CHAIN_MISMATCH',
            chain.checks
              .filter((c) => !c.ok)
              .map((c) => c.check)
              .join('; '),
          );
        return { data, text: lines.join('\n') };
      }),
    );

  program
    .command('login')
    .description('sign in to the ChainPe API with your key and keep an API key on this computer (never printed)')
    .action(
      wrap(async (ctx) => {
        const apiUrl = ctx.apiUrl();
        if (!apiUrl) throw new CliError('VALIDATION_ERROR', 'no ChainPe API: pass --api or set CHAINPE_API_URL');
        if (!ctx.address())
          throw new CliError('KEY_NOT_FOUND', `you have no key "${ctx.keyName()}" yet: run 'chainpe init' first`);
        await ctx.ensurePassphrase();
        const account = ctx.account();
        const apiKey = await mintApiKey({ apiUrl, account, chainId: ctx.cfg().chainId });
        ctx.credentials.set(apiUrl, account.address, apiKey);
        if (ctx.env.CHAINPE_API_KEY) ctx.io.err('Note: CHAINPE_API_KEY is set and is used instead of this sign-in.');
        return {
          data: { address: account.address, apiUrl, file: ctx.credentials.file },
          text: `✓ signed in to ${apiUrl} as ${account.address}. The API key is in ${ctx.credentials.file} (only you can read it).`,
        };
      }),
    );
  program
    .command('logout')
    .description('delete the API key that login stored for your key')
    .action(
      wrap(async (ctx) => {
        const apiUrl = ctx.apiUrl();
        const address = ctx.address();
        const removed = !!apiUrl && !!address && ctx.credentials.remove(apiUrl, address);
        if (ctx.env.CHAINPE_API_KEY) ctx.io.err('Note: CHAINPE_API_KEY is still set in your environment.');
        return {
          data: { removed, apiUrl: apiUrl ?? null, address: address ?? null },
          text: removed ? `✓ signed out of ${apiUrl}` : 'You were not signed in.',
        };
      }),
    );

  const keys = program.command('keys').description('key management (never prints private keys)');
  keys.command('list').action(
    wrap(async (ctx) => ({
      data: ctx.keys.list(),
      text:
        ctx.keys
          .list()
          .map((k) => `${k.name}  ${k.address}`)
          .join('\n') || 'no keys',
    })),
  );
  keys
    .command('new <name>')
    .option('--testnet', 'testnet key (the only kind this build makes)')
    .action(
      wrap(async (ctx, name: string) => {
        const address = ctx.createKey(name);
        return { data: { name, address }, text: `Created key "${name}": ${address}` };
      }),
    );
  keys.command('export-address <name>').action(
    wrap(async (ctx, name: string) => {
      const k = ctx.keys.list().find((x) => x.name === name);
      if (!k) throw new CliError('KEY_NOT_FOUND', `no key "${name}"`);
      return { data: { name, address: k.address }, text: k.address };
    }),
  );
  keys.command('remove <name>').action(
    wrap(async (ctx, name: string) => {
      if (!ctx.opts.yes)
        throw new CliError('CONFIRMATION_REQUIRED', `removing "${name}" deletes the keystore file: pass --yes`);
      ctx.keys.remove(name);
      return { data: { name, removed: true }, text: `Removed key "${name}"` };
    }),
  );

  program
    .command('doctor')
    .description('chain, contracts, token, balances, API, keys, agent')
    .action(
      wrap(async (ctx) => {
        const checks: Array<{ check: string; ok: boolean; detail?: string }> = [];
        const cfg = ctx.cfg();
        const cp = ctx.sdk({ withAccount: false });
        const t0 = Date.now();
        const chain: {
          ok: boolean;
          checks: Array<{ check: string; ok: boolean; expected?: string; actual?: string }>;
        } = await checkChain(cfg, cp.publicClient).catch((e: unknown) => ({
          ok: false,
          checks: [{ check: 'rpc', ok: false, actual: String(e) }],
        }));
        checks.push({ check: 'rpc latency', ok: true, detail: `${Date.now() - t0} ms` });
        for (const c of chain.checks)
          checks.push({
            check: c.check,
            ok: c.ok,
            ...(c.ok ? {} : { detail: `expected ${c.expected ?? '?'} got ${c.actual ?? '?'}` }),
          });
        const api = ctx.apiUrl();
        if (api) {
          const h = await fetch(`${api.replace(/\/$/, '')}/health`)
            .then((r) => r.json() as Promise<{ ok: boolean }>)
            .catch(() => null);
          checks.push({ check: 'api health', ok: !!h?.ok, detail: api });
        } else checks.push({ check: 'api configured', ok: false, detail: 'set --api or CHAINPE_API_URL' });
        const key = ctx.keys.list().find((k) => k.name === ctx.keyName());
        checks.push({ check: 'key', ok: !!key || !!ctx.env.CHAINPE_PRIVATE_KEY, detail: key?.address ?? 'none' });
        if (key) {
          const bal = await cp.publicClient.getBalance({ address: key.address as `0x${string}` }).catch(() => 0n);
          checks.push({
            check: 'gas balance',
            ok: bal > 0n,
            detail: `${formatEther(bal)} ${cfg.nativeCurrency.symbol}`,
          });
        }
        const agent = ctx.config().agentId;
        checks.push({
          check: 'agent identity',
          ok: !!agent,
          detail: agent ? `agentId ${agent}` : "run 'chainpe agent register'",
        });
        const ok = checks.every((c) => c.ok);
        const text = checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.check}${c.detail ? `: ${c.detail}` : ''}`).join('\n');
        return { data: { ok, checks }, text };
      }),
    );

  program
    .command('faucet')
    .description('the faucet link (claims are manual on the website: captcha)')
    .action(
      wrap(async (ctx) => {
        const cfg = ctx.cfg();
        const k = ctx.keys.list().find((x) => x.name === ctx.keyName());
        if (!cfg.faucetUrl)
          throw new CliError('NO_FAUCET', `${cfg.id} has no faucet (local chain: anvil funds dev accounts)`);
        return {
          data: { faucetUrl: cfg.faucetUrl, address: k?.address ?? null },
          text: `Open ${cfg.faucetUrl} and claim for ${k?.address ?? '<your address>'}: 5 tQDAY and 1 tUSD8 per day (tUSD8 needs ETH/USDT/USDC on Ethereum mainnet at that address).`,
        };
      }),
    );

  // ---------------------------------------------------------------- agents
  const agent = program.command('agent').description('ERC-8004 identity');
  agent
    .command('register')
    .requiredOption('--name <name>')
    .requiredOption('--description <text>')
    .option('--capability <c...>', 'capabilities', [])
    .requiredOption('--endpoint <url>')
    .option('--image <url>')
    .option('--uri <url>', 'use your own hosted registration file')
    .action(
      wrap(
        async (
          ctx,
          f: {
            name: string;
            description: string;
            capability: string[];
            endpoint: string;
            image?: string;
            uri?: string;
          },
        ) => {
          const cp = ctx.sdk();
          const r = await cp.agents.register({
            name: f.name,
            description: f.description,
            capabilities: f.capability,
            endpoint: f.endpoint,
            ...(f.image ? { image: f.image } : {}),
            ...(f.uri ? { uri: f.uri } : {}),
          });
          ctx.saveConfig({ ...ctx.config(), agentId: r.agentId.toString() });
          return {
            data: {
              agentId: r.agentId.toString(),
              txHash: r.txHash,
              uriTxHash: r.uriTxHash,
              explorerUrl: r.explorerUrl || null,
              uri: r.uri,
            },
            text: `✓ registered agent #${r.agentId} · tx ${short(r.txHash)}${r.explorerUrl ? ` · ${r.explorerUrl}` : ''}`,
          };
        },
      ),
    );
  agent.command('inspect <agentId>').action(
    wrap(async (ctx, id: string) => {
      const r = (await ctx.sdk({ withAccount: false }).agents.inspect(BigInt(id))) as {
        agent: { name: string | null; owner: string; checks: Record<string, boolean> };
        services: unknown[];
      };
      const checks = Object.entries(r.agent.checks)
        .map(([k, v]) => `${v ? '✓' : '✗'} ${k}`)
        .join('  ');
      return {
        data: r,
        text: `Agent #${id} ${r.agent.name ?? '(no name yet)'} owned by ${r.agent.owner}\n${checks}\nservices: ${r.services.length}`,
      };
    }),
  );
  agent
    .command('wallet')
    .command('set <address>')
    .requiredOption('--key-of-wallet <name>', 'keystore name of the wallet key (it signs AgentWalletSet)')
    .action(
      wrap(async (ctx, address: string, f: { keyOfWallet: string }) => {
        const cp = ctx.sdk();
        const wallet = ctx.account(f.keyOfWallet);
        if (wallet.address.toLowerCase() !== address.toLowerCase())
          throw new CliError('VALIDATION_ERROR', `key "${f.keyOfWallet}" is ${wallet.address}, not ${address}`);
        const id = ctx.config().agentId;
        if (!id) throw new CliError('VALIDATION_ERROR', "no default agent: run 'chainpe agent register' first");
        const tx = await cp.agents.setWallet(BigInt(id), wallet);
        return {
          data: { agentId: id, wallet: wallet.address, txHash: tx },
          text: `✓ agent #${id} wallet set to ${wallet.address} · tx ${short(tx)}`,
        };
      }),
    );

  // ---------------------------------------------------------------- services
  const service = program.command('service').description('services (ServiceRegistry)');
  service
    .command('publish')
    .requiredOption('--name <name>')
    .requiredOption('--price <tUSD8>', 'e.g. 0.5')
    .option('--token <symbol>', 'tUSD8', 'tUSD8')
    .requiredOption('--category <slug>')
    .option('--mode <mode>', 'escrow | direct | both', 'escrow')
    .requiredOption('--endpoint <url>')
    .option('--completion <dur>', 'completion window', '10m')
    .option('--review <dur>', 'review window', '2m')
    .option('--validator <addr|none>', 'required validator', 'none')
    .option('--min-validation <0..100>', 'with --validator: minimum validator response for releaseWithValidation', '0')
    .option('--title <text>')
    .option('--description <text>')
    .action(
      wrap(
        async (
          ctx,
          f: {
            name: string;
            price: string;
            token: string;
            category: string;
            mode: string;
            endpoint: string;
            completion: string;
            review: string;
            validator: string;
            minValidation: string;
            title?: string;
            description?: string;
          },
        ) => {
          if (f.token !== 'tUSD8') throw new CliError('VALIDATION_ERROR', 'only tUSD8 is supported');
          if (f.validator !== 'none' && !/^0x[0-9a-fA-F]{40}$/.test(f.validator))
            throw new CliError('VALIDATION_ERROR', '--validator must be an address or none');
          const minValidation = parseUint(f.minValidation, '--min-validation', 100);
          if (minValidation > 0 && f.validator === 'none')
            throw new CliError('VALIDATION_ERROR', '--min-validation needs --validator <address>');
          const price = toAtomic(f.price);
          const modes = parseModes(f.mode);
          const cp = ctx.sdk();
          const metadata = serviceMetadata({
            name: f.name,
            category: f.category,
            ...(f.title ? { title: f.title } : {}),
            ...(f.description ? { description: f.description } : {}),
            completionWindowS: durationS(f.completion),
            price,
            modes,
            ...(f.validator !== 'none' ? { validator: f.validator } : {}),
          });
          const r = await cp.services.publish({
            name: f.name,
            price,
            category: f.category,
            modes,
            endpoint: f.endpoint,
            completionWindowS: durationS(f.completion),
            reviewWindowS: durationS(f.review),
            ...(f.validator !== 'none'
              ? { validator: f.validator as `0x${string}`, minValidationScore: minValidation }
              : {}),
            metadata,
          });
          return {
            data: {
              serviceId: r.serviceId,
              txHash: r.txHash,
              metadataURI: r.metadataURI,
              metadataHash: r.metadataHash,
              priceAtomic: price.toString(),
              modes,
            },
            text: `✓ published "${f.name}" (${fromAtomic(price)} tUSD8, ${modes.join('+')}) · service ${r.serviceId} · tx ${short(r.txHash)}`,
          };
        },
      ),
    );
  service
    .command('list')
    .option('--agent <id>')
    .action(
      wrap(async (ctx, f: { agent?: string }) => {
        const id = f.agent ?? ctx.config().agentId;
        if (!id) throw new CliError('VALIDATION_ERROR', '--agent <id> required');
        const r = (await ctx.sdk({ withAccount: false }).agents.inspect(BigInt(id))) as {
          services: Array<{ serviceId: string; name: string; priceAtomic: string; active: boolean }>;
        };
        return {
          data: r.services,
          text:
            r.services
              .map(
                (s) =>
                  `${s.name}  ${fromAtomic(BigInt(s.priceAtomic))} tUSD8  ${s.active ? 'active' : 'paused'}  ${s.serviceId}`,
              )
              .join('\n') || 'no services',
        };
      }),
    );

  program
    .command('discover [query]')
    .option('--category <slug>')
    .option('--max <tUSD8>')
    .option('--mode <mode>')
    .option('--min-score <n>')
    .option('--limit <n>', 'max results', '10')
    .action(
      wrap(
        async (
          ctx,
          query: string | undefined,
          f: { category?: string; max?: string; mode?: PaymentMode; minScore?: string; limit: string },
        ) => {
          const list = await ctx.sdk({ withAccount: false }).services.discover({
            ...(query ? { q: query } : {}),
            ...(f.category ? { category: f.category } : {}),
            ...(f.max ? { maxPrice: toAtomic(f.max) } : {}),
            ...(f.mode ? { mode: f.mode } : {}),
            ...(f.minScore ? { minScore: parseInt(f.minScore, 10) } : {}),
            limit: parseInt(f.limit, 10),
          });
          const text =
            list
              .map(
                (s, i) =>
                  `${i + 1}. ${String(s.name)}  ${fromAtomic(s.priceAtomic)} tUSD8  agent #${s.agentId}  rank ${String(s.rank)}`,
              )
              .join('\n') || 'no services found';
          return { data: list, text };
        },
      ),
    );

  // ---------------------------------------------------------------- pay / history / requests
  program
    .command('pay <agentId>')
    .requiredOption('--service <name|id>')
    .option('--amount <tUSD8>', 'maximum you accept (default: the service price)')
    .option('--mode <mode>', 'auto | escrow | direct', 'auto')
    .option('--self-submit', 'send the tx yourself (pays tQDAY gas)')
    .option('--via-policy', 'pay from your PaymentPolicy vault with a session key (gasless)')
    .option('--session <key>', 'with --via-policy: the session key (keystore name or address)')
    .option(
      '--wait-approval <dur>',
      'with --via-policy: how long to wait for the owner approval (0 = do not wait)',
      '0',
    )
    .action(
      wrap(
        async (
          ctx,
          agentIdArg: string,
          f: {
            service: string;
            amount?: string;
            mode: string;
            selfSubmit?: boolean;
            viaPolicy?: boolean;
            session?: string;
            waitApproval: string;
          },
        ) => {
          if (f.viaPolicy && !f.session) throw new CliError('VALIDATION_ERROR', '--via-policy needs --session <key>');
          const cp = ctx.sdk({ withAccount: !f.viaPolicy || !!f.selfSubmit });
          let serviceId = f.service as Hex32;
          if (!/^0x[0-9a-fA-F]{64}$/.test(f.service)) {
            const ins = (await cp.agents.inspect(BigInt(agentIdArg))) as {
              services: Array<{ serviceId: Hex32; name: string }>;
            };
            const hit = ins.services.find((s) => s.name === f.service);
            if (!hit) throw new CliError('NOT_FOUND', `agent #${agentIdArg} has no service "${f.service}"`);
            serviceId = hit.serviceId;
          }
          const onchain = await cp.services.getOnChain(serviceId);
          if (onchain.agentId.toString() !== agentIdArg)
            throw new CliError('VALIDATION_ERROR', `service ${serviceId} belongs to agent #${onchain.agentId}`);
          const max = f.amount ? toAtomic(f.amount) : onchain.price;
          if (onchain.price > SPEND_CONFIRM_LIMIT && !ctx.opts.yesSpend)
            throw new CliError(
              'CONFIRMATION_REQUIRED',
              `this pays ${fromAtomic(onchain.price)} tUSD8 (> 1): pass --yes-spend`,
            );
          if (!ctx.opts.yes && !ctx.opts.yesSpend)
            throw new CliError(
              'CONFIRMATION_REQUIRED',
              `pay ${fromAtomic(onchain.price)} tUSD8 to agent #${agentIdArg} (${onchain.name}): pass --yes to confirm`,
            );
          const r = await cp.payments.pay(serviceId, {
            maxAmount: max,
            ...(f.mode !== 'auto' ? { mode: f.mode as PaymentMode } : {}),
            ...(f.selfSubmit ? { submit: 'self' as const } : {}),
            ...(f.viaPolicy
              ? {
                  viaPolicy: {
                    sessionKey: sessionAccount(ctx, f.session!),
                    approvalTimeoutMs: durationS(f.waitApproval) * 1000,
                    onApprovalRequired: ({ reasonText }: { reasonText: string | null }) => {
                      if (f.waitApproval !== '0' && reasonText) ctx.io.err(reasonText);
                    },
                  },
                }
              : {}),
          });
          return {
            data: {
              requestId: r.requestId,
              paymentId: r.paymentId,
              mode: r.mode,
              txHash: r.txHash,
              finality: r.status.finality,
              amountAtomic: r.intent.amount.toString(),
              explorerUrl: r.explorerUrl || null,
            },
            text: `✓ paid ${fromAtomic(r.intent.amount)} tUSD8 (${r.mode}) · payment ${r.paymentId} · tx ${short(r.txHash ?? '')} · ${r.status.finality}`,
          };
        },
      ),
    );

  program
    .command('history')
    .option('--agent <id>')
    .option('--role <role>', 'payer | payee')
    .option('--limit <n>', 'rows', '20')
    .action(
      wrap(async (ctx, f: { agent?: string; role?: 'payer' | 'payee'; limit: string }) => {
        const id = f.agent ?? ctx.config().agentId;
        const r = await ctx.sdk({ withAccount: false }).payments.history({
          ...(id ? { agentId: BigInt(id) } : {}),
          ...(f.role ? { role: f.role } : {}),
          limit: parseInt(f.limit, 10),
        });
        const text =
          r.data
            .map(
              (p) =>
                `${String(p.blockTime ?? '')}  ${String(p.mode)}  ${String(p.display)}  ${String(p.escrowStatus ?? p.receiptStatus)}  ${String(p.paymentId)}`,
            )
            .join('\n') || 'no payments';
        return { data: r.data, text };
      }),
    );

  const request = program.command('request').description('request lifecycle');
  request.command('status <requestId>').action(
    wrap(async (ctx, id: string) => {
      const r = await ctx.sdk({ withAccount: false }).requests.status(id as Hex32);
      return { data: r, text: `request ${id}: ${String(r.status)}${r.outcome ? ` (${String(r.outcome)})` : ''}` };
    }),
  );
  request.command('confirm <requestId>').action(
    wrap(async (ctx, id: string) => {
      const cp = ctx.sdk();
      const r = (await cp.requests.status(id as Hex32)) as { paymentId: Hex32; mode: PaymentMode };
      const tx = await cp.requests.confirm(r.paymentId, r.mode);
      return { data: { requestId: id, txHash: tx }, text: `✓ confirmed · tx ${short(tx)}` };
    }),
  );
  request
    .command('dispute <requestId>')
    .requiredOption('--reason <text>')
    .option('--code <code>', 'reason code', 'WRONG_OUTPUT')
    .action(
      wrap(async (ctx, id: string, f: { reason: string; code: string }) => {
        const cp = ctx.sdk();
        const r = (await cp.requests.status(id as Hex32)) as { paymentId: Hex32 };
        const tx = await cp.requests.dispute(r.paymentId, { code: f.code, text: f.reason }, id as Hex32);
        return { data: { requestId: id, txHash: tx }, text: `✓ dispute opened · tx ${short(tx)}` };
      }),
    );

  // ---------------------------------------------------------------- trust
  const trust = program.command('trust').description('trust scores (API) and their TrustScoreRegistry commitments');
  trust
    .command('show <agentId>')
    .description('latest computed score (API) next to the on-chain commitment (TrustScoreRegistry.getScore)')
    .option('--onchain', 'read only the TrustScoreRegistry (no API needed)')
    .option('--max-age <s>', 'freshness window for isFresh', '86400')
    .action(
      wrap(async (ctx, id: string, f: { onchain?: boolean; maxAge: string }) => {
        const agentId = parseAgentId(id);
        const maxAge = parseUint(f.maxAge, '--max-age', 2 ** 32 - 1);
        const cp = ctx.sdk({ withAccount: false });
        const chain = await readCommitment(cp, agentId, maxAge);
        const api = f.onchain ? null : await cp.requireApi().get<ApiTrust>(`/trust/${agentId}?maxAge=${maxAge}`);
        const data = {
          agentId: agentId.toString(),
          computed: api
            ? {
                score: api.score,
                confidence: api.confidence,
                band: api.band,
                confidenceBand: api.confidenceBand,
                riskFlagsMask: api.riskFlagsMask,
                flags: api.flags.map((x) => x.code),
                modelVersion: api.modelVersion,
                computedAt: api.computedAt,
                inputBlock: api.inputBlock,
                evidenceRoot: api.evidenceRoot,
              }
            : null,
          onchain: chain,
          inSync: api && chain ? chain.computedAt === api.computedAt && chain.evidenceRoot === api.evidenceRoot : null,
        };
        const lines: string[] = [];
        if (api) {
          lines.push(
            `Agent #${agentId} trust ${api.score}/100 (${api.band}), confidence ${api.confidence} (${api.confidenceBand}) · model v${api.modelVersion} · computed ${api.computedAt} at block ${api.inputBlock}`,
          );
          lines.push(
            api.flags.length ? `flags: ${api.flags.map((x) => `${x.code} (${x.severity})`).join(', ')}` : 'flags: none',
          );
        }
        lines.push(
          chain
            ? `on-chain: ${chain.score}/100, confidence ${chain.confidence}, flags mask ${chain.riskFlags} · computed ${chain.computedAt} · committed ${chain.committedAt} · ${chain.fresh ? 'fresh' : 'STALE'} (max age ${maxAge} s)${data.inSync === false ? ' · differs from the latest computation (next commit pending)' : ''}`
            : `on-chain: never committed (policies treat agent #${agentId} as TrustScoreMissing)`,
        );
        return { data, text: lines.join('\n') };
      }),
    );
  trust
    .command('commit <agentId>')
    .description('commit the latest computed score now with commitScore (key must hold SCORER_ROLE; costs tQDAY gas)')
    .option('--dry-run', 'simulate only: show what would be committed, send nothing')
    .action(
      wrap(async (ctx, id: string, f: { dryRun?: boolean }) => {
        const agentId = parseAgentId(id);
        const cp = ctx.sdk();
        const registry = requireContract(cp.cfg, 'trustScoreRegistry');
        const api = await cp.requireApi().get<ApiTrust>(`/trust/${agentId}`);
        if (!api.computedAt || !/^0x[0-9a-fA-F]{64}$/.test(api.evidenceRoot))
          throw new CliError('TRUST_NOT_COMPUTED', `agent #${agentId} has no computed trust score yet`);
        const computedAt = BigInt(Date.parse(api.computedAt)) / 1000n;
        const commitment = {
          score: api.score,
          confidence: api.confidence,
          riskFlags: api.riskFlagsMask,
          modelVersion: api.modelVersion,
          computedAt,
          committedAt: 0n,
          evidenceRoot: api.evidenceRoot as Hex,
        };
        const shown = {
          agentId: agentId.toString(),
          score: api.score,
          confidence: api.confidence,
          riskFlags: api.riskFlagsMask,
          modelVersion: api.modelVersion,
          computedAt: api.computedAt,
          evidenceRoot: api.evidenceRoot,
        };
        const current = await readCommitment(cp, agentId, 86_400);
        if (current && BigInt(Date.parse(current.computedAt)) / 1000n >= computedAt)
          return {
            data: { ...shown, sent: false, reason: 'already committed', txHash: null },
            text: `Agent #${agentId}: the on-chain commitment (computed ${current.computedAt}) is already the latest computation; nothing sent.`,
          };
        const scorer = cp.account!.address;
        let request;
        try {
          ({ request } = await cp.publicClient.simulateContract({
            account: cp.account!,
            address: registry,
            abi: trustScoreRegistryAbi,
            functionName: 'commitScore',
            args: [agentId, commitment],
          }));
        } catch (e) {
          throw commitError(e, scorer);
        }
        if (f.dryRun)
          return {
            data: { ...shown, sent: false, reason: 'dry run', txHash: null, scorer },
            text: `Dry run: commitScore(#${agentId}, ${api.score}/100, confidence ${api.confidence}, flags ${api.riskFlagsMask}) from ${scorer} would succeed; nothing sent.`,
          };
        const txHash = await cp.wallet!.writeContract(request);
        const rc = await cp.publicClient.waitForTransactionReceipt({ hash: txHash });
        if (rc.status !== 'success') throw new CliError('TX_REVERTED', `commitScore reverted in tx ${txHash}`);
        const link = cp.cfg.explorerUrl ? `${cp.cfg.explorerUrl}/tx/${txHash}` : null;
        return {
          data: { ...shown, sent: true, txHash, gasUsed: rc.gasUsed, blockNumber: rc.blockNumber, explorerUrl: link },
          text: `✓ committed agent #${agentId}: ${api.score}/100, confidence ${api.confidence} · tx ${short(txHash)} · gas ${rc.gasUsed}${link ? ` · ${link}` : ''}`,
        };
      }),
    );

  // ---------------------------------------------------------------- policy / reputation / trust evaluate+history
  registerM5(program, wrap as never, trust);

  // ---------------------------------------------------------------- admin dispute desk
  registerAdmin(program, wrap as never);

  // ---------------------------------------------------------------- proxy
  program
    .command('start')
    .description(
      'run the 402 proxy in front of your API for a published service (`wrap` does everything in one command)',
    )
    .requiredOption('--target <url>', 'your existing API')
    .requiredOption('--service <id>', 'serviceId this proxy sells')
    .option('--port <n>', 'port', '4402')
    .option('--host <host>', 'bind address', '127.0.0.1')
    .action(
      wrap(async (ctx, f: { target: string; service: string; port: string; host: string }) => {
        const live = colorOn(env, !o.io && process.stdout.isTTY, ctx.opts.json);
        const p = await startProxy({
          ctx,
          target: f.target,
          serviceId: f.service as Hex32,
          port: parseInt(f.port, 10),
          host: f.host,
          ...(live ? { onEvent: (e) => io.out(proxyLine(e)) } : {}),
        });
        const text = `proxy listening on ${p.url} → ${f.target}`;
        if (o.onProxy) o.onProxy(p);
        else {
          // print before waiting: the proxy runs until it is stopped, so a returned text would never show
          io.out(
            ctx.opts.json
              ? jsonText({ ok: true, data: { url: p.url, serviceId: f.service } })
              : live
                ? paint(`● live  ${text}`) + '\n'
                : text,
          );
          await new Promise(() => {}); // run until killed
        }
        return { data: { url: p.url, serviceId: f.service }, text };
      }),
    );

  program
    .command('wrap <url>')
    .description(
      'sell an existing HTTP API: creates a key if needed, registers your agent, publishes the service and starts the payment proxy. Run it again to continue or restart',
    )
    .option(
      '--public-url <https url>',
      'address buyers call. It must reach the proxy that this command starts (tunnel or web server), not your API',
    )
    .option('--name <name>', 'service name: a-z, 0-9, - (default: from the url)')
    .option('--price <tUSD8>', 'price per call, e.g. 0.01')
    .option('--category <slug>', 'e.g. research, translation, data')
    .option('--description <text>', 'one sentence about what it does')
    .option('--agent-name <name>', 'name of a newly registered agent (default: the service name)')
    .option('--agent <id>', 'use this agent of yours')
    .option('--mode <mode>', 'escrow | direct | both (default for a new service: escrow)')
    .option('--completion <dur>', 'completion window (default 10m)')
    .option('--review <dur>', 'review window (default 2m)')
    .option('--port <n>', 'proxy port', '4402')
    .option('--host <host>', 'proxy bind address', '127.0.0.1')
    .option('--dry-run', 'only print the plan: nothing is created, signed or sent')
    .action(
      wrap(async (ctx, url: string, f: WrapFlags) => {
        const r = await wrapApi(ctx, url, f, { ...wrapDeps, ...o.wrapDeps });
        if (r.proxy && o.onProxy) o.onProxy(r.proxy);
        else if (r.proxy) {
          io.out(ctx.opts.json ? jsonText({ ok: true, data: r.data }) : r.text);
          await new Promise(() => {}); // run until killed
        }
        return r;
      }),
    );

  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (e) {
    if (e instanceof CommanderError) {
      if (e.code === 'commander.helpDisplayed' || e.code === 'commander.version' || e.code === 'commander.help')
        return 0;
      return 1;
    }
    throw e;
  }
  return exit;
}

const short = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h);

interface ApiTrust {
  agentId: string;
  score: number;
  confidence: number;
  band: string;
  confidenceBand: string;
  flags: Array<{ code: string; severity: string; sentence: string }>;
  riskFlagsMask: number;
  modelVersion: number;
  computedAt: string | null;
  inputBlock: number;
  evidenceRoot: string;
}

function parseAgentId(v: string): bigint {
  if (!/^\d{1,78}$/.test(v)) throw new CliError('VALIDATION_ERROR', `agentId "${v}" must be a decimal number`);
  return BigInt(v);
}

function parseUint(v: string, name: string, max: number): number {
  if (!/^\d{1,10}$/.test(v) || parseInt(v, 10) > max)
    throw new CliError('VALIDATION_ERROR', `${name} must be an integer 0..${max}`);
  return parseInt(v, 10);
}

/** TrustScoreRegistry.getScore + isFresh; null when never committed (computedAt == 0). */
async function readCommitment(cp: ReturnType<Context['sdk']>, agentId: bigint, maxAge: number) {
  const registry = requireContract(cp.cfg, 'trustScoreRegistry');
  const [c, fresh] = await Promise.all([
    cp.publicClient.readContract({
      address: registry,
      abi: trustScoreRegistryAbi,
      functionName: 'getScore',
      args: [agentId],
    }) as Promise<{
      score: number;
      confidence: number;
      riskFlags: number;
      modelVersion: number;
      computedAt: bigint;
      committedAt: bigint;
      evidenceRoot: Hex;
    }>,
    cp.publicClient.readContract({
      address: registry,
      abi: trustScoreRegistryAbi,
      functionName: 'isFresh',
      args: [agentId, maxAge],
    }) as Promise<boolean>,
  ]);
  if (c.computedAt === 0n) return null;
  const iso = (s: bigint) => new Date(parseInt(s.toString(), 10) * 1000).toISOString();
  return {
    score: c.score,
    confidence: c.confidence,
    riskFlags: c.riskFlags,
    modelVersion: c.modelVersion,
    computedAt: iso(c.computedAt),
    committedAt: iso(c.committedAt),
    evidenceRoot: c.evidenceRoot.toLowerCase(),
    fresh,
  };
}

/** commitScore reverts → sentences (errors). */
function commitError(e: unknown, scorer: string): Error {
  const rev = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  const name = rev instanceof ContractFunctionRevertedError ? rev.data?.errorName : undefined;
  switch (name) {
    case 'AccessControlUnauthorizedAccount':
      return new CliError(
        'NOT_SCORER',
        `${scorer} does not hold SCORER_ROLE on the TrustScoreRegistry; use the scorer key`,
      );
    case 'StaleCommitment':
      return new CliError('STALE_COMMITMENT', 'the registry already holds a commitment at least this recent');
    case 'UnknownModel':
      return new CliError('UNKNOWN_MODEL', 'this model version is not registered on the TrustScoreRegistry');
    case 'FutureCommitment':
      return new CliError('FUTURE_COMMITMENT', 'computedAt is ahead of the chain clock; retry in a minute');
    case undefined:
      return e instanceof Error ? e : new Error(String(e));
    default:
      return new CliError('TX_REVERTED', `commitScore would revert: ${name}`);
  }
}
