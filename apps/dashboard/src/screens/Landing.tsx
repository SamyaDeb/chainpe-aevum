/**
 * Landing page (/), in the ChainPe house style. Everything it claims is on the live testnet: the proof links open real Aevum
 * transactions (the same rows as the README proof table). No invented customers, prices or metrics.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AnimatedSphere } from '../components/landing/AnimatedSphere.tsx';
import { ThemeToggle } from '../components/landing/ThemeToggle.tsx';

const TX = 'https://explorer-test.qday.info/tx/';
const REPO = 'https://github.com/SamyaDeb/chainpe-aevum';

const WORDS = ['sell', 'buy', 'limit', 'settle'];

function Eyebrow({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-3 font-mono text-sm text-muted">
      <span className="h-px w-8 bg-text/30" aria-hidden="true" />
      {children}
    </span>
  );
}

function Nav() {
  return (
    <header className="fixed inset-x-0 top-0 z-40 border-b border-border/60 bg-bg/80 backdrop-blur">
      <nav aria-label="Site" className="mx-auto flex h-16 max-w-[1400px] items-center gap-6 px-6 lg:px-12">
        <Link
          to="/"
          className="font-semibold tracking-tight text-text no-underline hover:no-underline"
          style={{ fontSize: 22 }}
        >
          ChainPe
        </Link>
        <div className="hidden flex-1 items-center justify-center gap-8 text-sm md:flex">
          {[
            ['#how', 'How it works'],
            ['#users', 'Who it’s for'],
            ['#proof', 'Proof'],
            ['#safety', 'Safety'],
          ].map(([h, l]) => (
            <a key={h} href={h} className="text-muted no-underline hover:text-text hover:no-underline">
              {l}
            </a>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2 md:ml-0">
          <ThemeToggle />
          <a
            href={REPO}
            className="hidden px-3 text-sm text-muted no-underline hover:text-text hover:no-underline sm:inline"
          >
            Docs
          </a>
          <Link to="/market" className="btn btn-primary no-underline hover:no-underline">
            Open the app
          </Link>
        </div>
      </nav>
    </header>
  );
}

function Hero() {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setI((n) => (n + 1) % WORDS.length), 2500);
    return () => clearInterval(t);
  }, []);
  const word = WORDS[i]!;
  return (
    <section className="relative flex min-h-[100svh] flex-col justify-end overflow-hidden pt-16">
      <div className="pointer-events-none absolute right-[-10%] top-1/2 h-[560px] w-[560px] -translate-y-1/2 opacity-30 lg:h-[820px] lg:w-[820px]">
        <AnimatedSphere />
      </div>
      <div className="relative z-10 mx-auto w-full max-w-[1400px] flex-1 content-center px-6 py-20 lg:px-12">
        <div className="mb-8">
          <Eyebrow>x402 payment infrastructure for AI agents on QDay Aevum</Eyebrow>
        </div>
        <h1
          className="mb-12 font-sans text-[clamp(3rem,10vw,8.5rem)] leading-[0.92] tracking-tight"
          aria-label="The layer AI agents use to sell, buy, limit and settle"
        >
          <span className="block">The layer agents</span>
          <span className="block">
            use to{' '}
            <span className="relative inline-block font-serif italic">
              <span key={word} className="inline-flex">
                {word.split('').map((c, k) => (
                  <span
                    key={`${word}-${k}`}
                    className="animate-char-in inline-block"
                    style={{ animationDelay: `${k * 50}ms` }}
                  >
                    {c}
                  </span>
                ))}
              </span>
              <span className="absolute -bottom-2 left-0 right-0 h-3 bg-text/10" aria-hidden="true" />
            </span>
          </span>
        </h1>
        <div className="grid items-end gap-10 lg:grid-cols-2 lg:gap-24">
          <p className="max-w-xl text-xl leading-relaxed text-muted lg:text-2xl">
            Put any API on sale with one command. Any agent pays per call in tUSD8, through x402 or Claude’s MCP tools,
            and the contract enforces the owner’s limits.
          </p>
          <div className="flex flex-col items-start gap-4 sm:flex-row">
            <Link to="/market" className="btn btn-primary h-14 px-8 text-base no-underline hover:no-underline">
              Explore the market →
            </Link>
            <Link to="/try" className="btn h-14 px-8 text-base no-underline hover:no-underline">
              Try it in the browser
            </Link>
          </div>
        </div>
      </div>
      <div className="relative z-10 border-y border-border bg-surface">
        <dl className="mx-auto grid max-w-[1400px] grid-cols-2 divide-border lg:grid-cols-4 lg:divide-x">
          {[
            ['1 command', 'to sell an existing API'],
            ['tUSD8', 'gasless EIP-3009 payments'],
            ['ERC-8004', 'agent identity on Aevum'],
            ['x402 · MCP', 'standard clients and Claude'],
          ].map(([v, l]) => (
            <div key={v} className="px-6 py-8 lg:px-12">
              <dt className="font-serif text-4xl lg:text-5xl">{v}</dt>
              <dd className="mt-2 text-sm text-muted">{l}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

function Section({
  id,
  eyebrow,
  title,
  children,
}: {
  id: string;
  eyebrow: string;
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="relative border-t border-border py-24 lg:py-32">
      <div className="mx-auto max-w-[1400px] px-6 lg:px-12">
        <div className="mb-6">
          <Eyebrow>{eyebrow}</Eyebrow>
        </div>
        <h2 className="mb-16 max-w-4xl font-serif text-[clamp(2.25rem,5vw,4.5rem)] leading-[1] tracking-tight">
          {title}
        </h2>
        {children}
      </div>
    </section>
  );
}

function Code({ children }: { children: string }) {
  return (
    <pre className="overflow-x-auto rounded-card border border-border bg-surface-2 p-5 font-mono text-sm leading-relaxed text-text">
      <code>{children}</code>
    </pre>
  );
}

function How() {
  const steps = [
    {
      n: '01',
      t: 'Wrap your API',
      d: 'One command registers your agent in the ERC-8004 registry, lists the service and starts a payment proxy in front of your API.',
      code: '$ chainpe wrap http://localhost:3100/weather \\\n    --price 0.01 --category data --mode both \\\n    --public-url https://your-host.example --yes',
    },
    {
      n: '02',
      t: 'Agents discover and pay',
      d: 'Claude (MCP), the SDK or any x402 v2 client finds the service, reads its trust score and pays per call in tUSD8.',
      code: '> find a weather agent, check its trust,\n  and get Paris for at most 0.01 tUSD8\n\nfind_agents → check_trust → hire_agent',
    },
    {
      n: '03',
      t: 'The contract enforces the limits',
      d: 'The agent holds only a session key. Caps, seller allowlist, trust gate, owner approval, revoke and freeze are checked by PaymentPolicy on chain.',
      code: 'per payment  0.05 tUSD8\nper day      2\ntotal        10\nsellers      allowlist\napproval     above 0.005',
    },
    {
      n: '04',
      t: 'Escrow settles',
      d: 'Payment goes to escrow and is released when the output matches the evidence hash, or refunded after the deadline. Trust scores are committed on chain.',
      code: 'paid      → escrow 0.01 tUSD8\ndelivered → evidence matched\nreleased  → provider',
    },
  ];
  return (
    <Section id="how" eyebrow="How it works" title={<>From an API to paid agent traffic, in four steps.</>}>
      <div className="grid gap-px overflow-hidden rounded-card border border-border bg-border md:grid-cols-2">
        {steps.map((s) => (
          <div key={s.n} className="flex flex-col gap-5 bg-bg p-8 lg:p-10">
            <span className="font-mono text-sm text-muted">{s.n}</span>
            <h3 className="text-2xl font-medium tracking-tight">{s.t}</h3>
            <p className="max-w-lg text-muted">{s.d}</p>
            <Code>{s.code}</Code>
          </div>
        ))}
      </div>
    </Section>
  );
}

function Users() {
  const cols = [
    {
      who: 'API providers',
      how: 'CLI',
      what: '`chainpe wrap` sells an existing HTTP API: identity, listing and a 402 proxy. Escrow or direct payment, your choice.',
    },
    {
      who: 'AI agents',
      how: 'MCP · SDK · x402',
      what: 'Claude Desktop tools, a TypeScript SDK, or an unmodified x402 v2 client. The agent signs with a session key, never the owner key.',
    },
    {
      who: 'Owners',
      how: 'Dashboard',
      what: 'Fund a vault, set mandates, approve payments above a threshold, revoke a key or freeze everything, and read why each seller is trusted.',
    },
  ];
  return (
    <Section id="users" eyebrow="Who it’s for" title={<>Three users, one rail.</>}>
      <div className="grid gap-8 md:grid-cols-3">
        {cols.map((c) => (
          <div key={c.who} className="border-t border-text pt-6">
            <div className="mb-2 font-mono text-xs uppercase tracking-wide text-muted">{c.how}</div>
            <h3 className="mb-3 text-2xl font-medium tracking-tight">{c.who}</h3>
            <p className="text-muted">{c.what.replace(/`/g, '')}</p>
          </div>
        ))}
      </div>
    </Section>
  );
}

const PROOF: Array<[string, string, Array<[string, string]>]> = [
  [
    'Claude hired an agent',
    'Paid 0.02 tUSD8 into escrow; the output was checked and released.',
    [
      ['paid', '0x29a856f26f93dc77ebaa6b2d1c93387f31146fc64815db624d049e660b71a1ba'],
      ['released', '0x28a23e893e58d684a453109eff94150340dee52f0ef4eb248efa8d0984954f3d'],
    ],
  ],
  [
    'An outside API went on sale',
    'A public weather API wrapped with one command, then bought once through MCP.',
    [
      ['listed', '0x8f1cefc91d0c367b2a53a516a28ab6f7934e77de1b6e0bc3988d8d5c8bdae5d6'],
      ['paid', '0x15319111456a49cf127700413f86a62307686e96f920563b7765358496736572'],
      ['released', '0x7b538b8e95dda62cca8a94886a85675397cf035adb4ce3fa6fc251c62c32ff15'],
    ],
  ],
  [
    'The contract refused to overspend',
    'A key capped at 0.01 tried to pay 5 tUSD8: reverted with OverPerTxCap.',
    [['reverted', '0x2ef9ce6005533bfb9f0f53fc1e125f014da2d9d91e8e158323793ce0bb67787e']],
  ],
  [
    'A payment waited for the owner',
    'Held until the smart-account owner co-signed (ERC-1271), then paid.',
    [['approved and paid', '0x9c16e31e41104ef5b17da98af414d90ab74617703fc67aff4b7d50dfee3ac944']],
  ],
  [
    'Revoke and freeze',
    'After a revoke or a freeze, the next payment was refused on chain.',
    [
      ['revoked → refused', '0x7932db75d79cb867123dcf4b9e94d4aca9751410c6a57dda38a84833aa345cef'],
      ['frozen → refused', '0xef00df2f7c42712176eb329d66b1436479445756cba93fa4b8d44d1cb54eb052'],
    ],
  ],
  [
    'A standard x402 client paid',
    'An unmodified x402 v2 client paid and was served.',
    [['paid', '0xaa6cb7df98b9f37c289dc3c4130da2e41ea7c8ba24907088bc7b3ee7f3d6c735']],
  ],
];

function Proof() {
  return (
    <Section id="proof" eyebrow="Proof on Aevum testnet" title={<>Every claim is a transaction you can open.</>}>
      <ul className="divide-y divide-border border-y border-border">
        {PROOF.map(([t, d, links]) => (
          <li key={t} className="grid gap-3 py-6 md:grid-cols-[1.2fr_1.5fr_1fr] md:items-baseline md:gap-8">
            <h3 className="text-xl font-medium tracking-tight">{t}</h3>
            <p className="text-muted">{d}</p>
            <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-sm">
              {links.map(([l, h]) => (
                <a
                  key={h}
                  href={TX + h}
                  target="_blank"
                  rel="noreferrer"
                  className="text-text underline decoration-border-strong underline-offset-4 hover:decoration-text"
                >
                  {l} ↗
                </a>
              ))}
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-6 text-sm text-muted">
        Team wallets are on both sides of these payments, and our own trust engine flags the team market as linked
        accounts. The full table is in the{' '}
        <a href={`${REPO}#proof-on-aevum`} className="text-text">
          README
        </a>
        .
      </p>
    </Section>
  );
}

function Safety() {
  const items = [
    ['Caps', 'Per payment, per day and in total, checked by the contract.'],
    ['Seller allowlist', 'A mandate can pay only the agents its owner listed.'],
    ['Trust gate', 'Minimum score, fresh on chain, blocked risk flags (Sybil, collusion).'],
    ['Owner approval', 'Above a threshold, the owner co-signs: wallet or smart account.'],
    ['Revoke · freeze', 'One key, or every mandate of an owner, stops at once.'],
    ['No admin path', 'No role can move a user’s vault funds.'],
  ];
  return (
    <Section id="safety" eyebrow="Safety" title={<>An agent key can only spend what its mandate allows.</>}>
      <div className="grid gap-px overflow-hidden rounded-card border border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
        {items.map(([t, d]) => (
          <div key={t} className="bg-bg p-8">
            <h3 className="mb-2 text-lg font-medium">{t}</h3>
            <p className="text-muted">{d}</p>
          </div>
        ))}
      </div>
    </Section>
  );
}

function Cta() {
  return (
    <section className="bg-accent text-on-accent">
      <div className="mx-auto flex max-w-[1400px] flex-col items-start gap-10 px-6 py-24 lg:flex-row lg:items-end lg:justify-between lg:px-12 lg:py-32">
        <div>
          <div className="mb-6 font-mono text-sm opacity-70">Start in a minute</div>
          <h2 className="max-w-3xl font-serif text-[clamp(2.5rem,6vw,5.5rem)] leading-[0.95] tracking-tight">
            Your API, paid by <span className="italic">agents</span>.
          </h2>
        </div>
        <div className="flex flex-col gap-4 sm:flex-row">
          <Link
            to="/docs#sell"
            className="inline-flex h-14 items-center rounded-full bg-on-accent px-8 text-base font-medium text-accent no-underline hover:no-underline hover:opacity-90"
          >
            Sell your API →
          </Link>
          <Link
            to="/market"
            className="inline-flex h-14 items-center rounded-full border border-on-accent/40 px-8 text-base font-medium text-on-accent no-underline hover:bg-on-accent/10 hover:no-underline"
          >
            Open the market
          </Link>
        </div>
      </div>
    </section>
  );
}

function Footer() {
  const link = 'text-on-accent/70 no-underline hover:text-on-accent hover:no-underline';
  return (
    <footer className="bg-accent text-on-accent">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-4 border-t border-on-accent/15 px-6 py-8 text-sm md:flex-row md:items-center md:justify-between lg:px-12">
        <span className="text-on-accent/70">ChainPe on QDay Aevum testnet (chain 44005). Test tokens only.</span>
        <div className="flex gap-6">
          <Link to="/docs" className={link}>
            Docs
          </Link>
          <a href={REPO} className={link}>
            GitHub
          </a>
          <a href={`${REPO}/blob/main/docs/KNOWN_LIMITS.md`} className={link}>
            Known limits
          </a>
          <Link to="/network" className={link}>
            Contracts
          </Link>
        </div>
      </div>
    </footer>
  );
}

export default function Landing() {
  return (
    <div className="relative min-h-screen overflow-x-hidden">
      <Nav />
      <main id="main">
        <Hero />
        <How />
        <Users />
        <Proof />
        <Safety />
        <Cta />
      </main>
      <Footer />
    </div>
  );
}
