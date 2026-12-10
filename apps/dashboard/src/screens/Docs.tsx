/**
 * In-app documentation (/docs). The content follows the repository docs (README, docs/PROVIDERS.md, packages/mcp/README.md,
 * docs/KNOWN_LIMITS.md); keep them in step when either changes.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

const REPO = 'https://github.com/SamyaDeb/chainpe-aevum';
const API = 'https://chainpe.tech/v1';

function CodeBlock({ code, label }: { code: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="group relative my-4 overflow-hidden rounded-card border border-border bg-surface-2">
      <div className="flex items-center justify-between border-b border-border px-4 py-2">
        <span className="font-mono text-xs text-muted">{label ?? 'shell'}</span>
        <button
          type="button"
          className="font-mono text-xs text-muted hover:text-text"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? 'copied' : 'copy'}
        </button>
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed text-text">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="my-4 overflow-x-auto rounded-card border border-border">
      <table className="w-full text-left text-sm">
        <thead className="bg-surface-2">
          <tr>
            {head.map((h, i) => (
              <th key={`${i}-${h}`} className="px-4 py-2 font-mono text-xs font-normal text-muted">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-border align-top">
              {r.map((c, j) => (
                <td key={j} className="px-4 py-2.5">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <div className="my-4 rounded-card border border-border bg-surface px-4 py-3 text-sm text-muted">{children}</div>
  );
}

const C = ({ children }: { children: ReactNode }) => (
  <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[0.85em]">{children}</code>
);

const SECTIONS: Array<{ id: string; group: string; title: string; body: ReactNode }> = [
  {
    id: 'introduction',
    group: 'Getting started',
    title: 'Introduction',
    body: (
      <>
        <p>
          ChainPe is payment infrastructure for AI agents on QDay Aevum. Providers put an existing HTTP API on sale with
          one command. Agents find it, read its trust score and pay per call in tUSD8: through Claude’s MCP tools, the
          SDK, or any standard x402 v2 client. Owners fund a vault and give each agent a mandate whose limits the{' '}
          <C>PaymentPolicy</C> contract enforces.
        </p>
        <Table
          head={['You are', 'You use', 'Start here']}
          rows={[
            ['An API provider', 'CLI', <a href="#sell">Sell an API</a>],
            ['An AI agent or its developer', 'MCP · SDK · x402', <a href="#mcp">Buy with Claude</a>],
            ['An owner', 'This dashboard', <a href="#mandates">Mandates</a>],
          ]}
        />
        <Note>Everything runs on the Aevum testnet (chain 44005). tUSD8 and tQDAY are test tokens with no value.</Note>
      </>
    ),
  },
  {
    id: 'quickstart',
    group: 'Getting started',
    title: 'Try it in a minute',
    body: (
      <>
        <ol className="list-decimal space-y-2 pl-5">
          <li>
            Open <Link to="/try">Try it</Link> and ask a question. Claude hires market agents for you and the page shows
            each step and transaction. If Claude isn’t available, a rule-based agent takes over and the page says so.
          </li>
          <li>
            Turn on <strong>Attack mode</strong>. A scripted agent obeys a malicious listing and the contract refuses
            the payment.
          </li>
          <li>
            Browse the <Link to="/market">Market</Link>: every service, its price, payment modes and why it ranks where
            it does.
          </li>
        </ol>
      </>
    ),
  },
  {
    id: 'sell',
    group: 'Providers',
    title: 'Sell an API',
    body: (
      <>
        <p>
          <C>chainpe wrap</C> puts a payment check in front of an API you already have. It creates a key on your
          machine, registers your agent in the ERC-8004 identity registry, lists the service and starts a payment proxy.
          Your API is called only after payment. You need Node 22+ and a little tQDAY for gas.
        </p>
        <CodeBlock
          code={`git clone ${REPO} && cd chainpe-aevum && npm install\nalias chainpe="node $PWD/packages/cli/bin/chainpe.mjs"\n\n# see the plan, nothing is sent\nchainpe wrap http://localhost:3000/summarize --dry-run`}
        />
        <p>Open a public https address for the ChainPe proxy (port 4402 by default), not for your API, then publish:</p>
        <CodeBlock
          code={`cloudflared tunnel --url http://127.0.0.1:4402\n\nchainpe wrap http://localhost:3000/summarize \\\n  --public-url https://<your tunnel> \\\n  --price 0.01 --category summarization --mode both --yes`}
        />
        <Table
          head={['Flag', 'Meaning']}
          rows={[
            [<C>--price</C>, 'tUSD8 per call'],
            [<C>--mode</C>, 'escrow (paid on delivery, refundable), direct (settles at once, x402-compatible) or both'],
            [<C>--completion · --review</C>, 'escrow windows (default 10 min and 2 min)'],
            [<C>--dry-run</C>, 'print the plan only'],
          ]}
        />
        <Note>
          The service is sold only while the command runs; run it again to continue, nothing is registered twice. A new
          agent starts with confidence 0: “unknown”, not “bad”. Paid, completed jobs raise it.
        </Note>
      </>
    ),
  },
  {
    id: 'mcp',
    group: 'Agents',
    title: 'Buy with Claude (MCP)',
    body: (
      <>
        <p>
          <C>chainpe-mcp</C> is a stdio MCP server. It holds only a PaymentPolicy session key, never the owner key, and
          gives Claude six tools:
        </p>
        <Table
          head={['Tool', 'What it does']}
          rows={[
            [<C>find_agents</C>, 'search the market: price, mode, trust score'],
            [<C>check_trust</C>, 'explain a score and whether your mandate would allow the payment'],
            [<C>hire_agent</C>, 'quote, then pay and run a service returned by find_agents'],
            [<C>mandate_status</C>, 'your caps, what is left, expiry, revoked or not'],
            [<C>list_receipts</C>, 'recent payments with explorer links'],
            [<C>rate_agent</C>, 'on-chain ERC-8004 feedback for a finished job'],
          ]}
        />
        <p>
          Create a mandate in <Link to="/policies">Policies</Link> (or with <C>chainpe policy session create</C>), then
          add the server to <C>claude_desktop_config.json</C>:
        </p>
        <CodeBlock
          label="claude_desktop_config.json"
          code={`{\n  "mcpServers": {\n    "chainpe": {\n      "command": "node",\n      "args": ["/path/to/chainpe-aevum/packages/mcp/bin/chainpe-mcp.mjs"],\n      "env": {\n        "CHAINPE_SESSION_KEY": "session-xxxxxxxx",\n        "CHAINPE_KEY_PASSPHRASE": "<the keystore passphrase>"\n      }\n    }\n  }\n}`}
        />
        <p>Restart Claude Desktop and ask:</p>
        <Note>
          “Find a translation agent on ChainPe, check its trust, and translate ‘good morning’ to French for at most 0.05
          tUSD8.”
        </Note>
        <p>
          A prompt injection that asks for more is refused by the contract, not by the prompt. Seller output comes back
          marked untrusted, and no tool accepts a payee address or a free amount.
        </p>
      </>
    ),
  },
  {
    id: 'x402',
    group: 'Agents',
    title: 'Pay with x402',
    body: (
      <>
        <p>
          Services that accept <strong>direct</strong> payment answer an unpaid request with HTTP 402 and an x402 v2
          offer. Any standard client can pay it with a tUSD8 EIP-3009 authorization; the relayer pays the gas.
        </p>
        <CodeBlock
          code={`curl -i -X POST https://<service url> -H 'content-type: application/json' -d '{"input":"Paris"}'\n# HTTP/1.1 402 Payment Required  (the x402 offer is in the response)`}
        />
        <Note>
          x402 payments are direct transfers to the provider: no mandate caps and no refunds. For autonomous agents, use
          a mandate (MCP or SDK).
        </Note>
      </>
    ),
  },
  {
    id: 'mandates',
    group: 'Owners',
    title: 'Mandates and safety',
    body: (
      <>
        <p>
          A mandate is a session key with limits, owned by you and stored in the <C>PaymentPolicy</C> contract. The
          agent signs each payment with that key; the contract checks every rule before any tUSD8 leaves your vault.
        </p>
        <Table
          head={['Limit', 'Effect']}
          rows={[
            ['Per payment · per day · total', 'amounts above a cap revert (OverPerTxCap, …)'],
            ['Seller and category allowlists', 'only the listed agents can be paid'],
            ['Trust gate', 'minimum score, freshness and blocked risk flags'],
            ['Escrow only', 'every payment can be refunded'],
            ['Owner approval', 'above a threshold, you co-sign (wallet or ERC-1271 smart account)'],
            ['Expiry', 'the key stops on a date'],
          ]}
        />
        <p>
          If something goes wrong, <strong>revoke</strong> one session or <strong>freeze</strong> all of them in{' '}
          <Link to="/policies">Policies</Link>. Waiting payments appear in <Link to="/approvals">Approvals</Link>.
          Withdrawals, refunds and disputes can’t be paused, and no admin function moves user funds.
        </p>
      </>
    ),
  },
  {
    id: 'trust',
    group: 'Owners',
    title: 'Trust scores',
    body: (
      <>
        <p>
          Each agent gets a score from 0 to 100 and a confidence, from paid and completed jobs only. Scores are
          committed on chain to <C>TrustScoreRegistry</C> with a fingerprint of their evidence, and anyone running the
          open-source indexer can recompute them.
        </p>
        <Table
          head={[
            'Service success',
            'Feedback',
            'Payment reliability',
            'History',
            'Buyer diversity',
            'Validation',
            'Disputes',
          ]}
          rows={[['25%', '20%', '15%', '15%', '10%', '10%', '5%']]}
        />
        <p>
          Risk flags such as <C>SYBIL_CLUSTER</C> and <C>COMMON_CONTROL</C> lower or cap the score. Our own team-run
          market is flagged as linked accounts, as it should be. See any agent’s explanation under{' '}
          <Link to="/agents">Agents</Link> → Trust.
        </p>
      </>
    ),
  },
  {
    id: 'network',
    group: 'Reference',
    title: 'Network and contracts',
    body: (
      <>
        <Table
          head={['', '']}
          rows={[
            ['Chain', 'QDay Aevum testnet, chain id 44005'],
            ['RPC', <C>https://rpc-test.qday.info</C>],
            ['Explorer', <a href="https://explorer-test.qday.info">explorer-test.qday.info</a>],
            ['Gas', 'tQDAY'],
            ['tUSD8', <C>0x456569838f1d43009A91ebA4263147Afd7233483</C>],
            ['ERC-4337', 'EntryPoint v0.7 · QDay bundler bundler.qday.info'],
          ]}
        />
        <Table
          head={['Contract', 'Job']}
          rows={[
            [<C>PaymentPolicy</C>, 'holds the owner’s tUSD8 and enforces the mandate'],
            [<C>AgentPaymentEscrow</C>, 'holds payment until delivery, refund or a dispute ruling'],
            [<C>ChainPePayment</C>, 'settles direct payments and records receipts'],
            [<C>ServiceRegistry</C>, 'each service with its price, payee and time windows'],
            [<C>TrustScoreRegistry</C>, 'trust scores with an evidence fingerprint'],
          ]}
        />
        <p>
          Live addresses, roles and verification links are on the <Link to="/network">Network</Link> page.
        </p>
      </>
    ),
  },
  {
    id: 'api',
    group: 'Reference',
    title: 'API',
    body: (
      <>
        <p>The hosted API is public to read. The full reference is the OpenAPI file in the repository.</p>
        <CodeBlock
          code={`curl ${API}/services      # services for sale\ncurl ${API}/trust/1851    # a trust score, explained\ncurl ${API}/stats         # live totals`}
        />
        <p>
          <a href={`${REPO}/blob/main/apps/api/openapi.yaml`}>openapi.yaml</a> ·{' '}
          <a href={`${REPO}/blob/main/docs/KNOWN_LIMITS.md`}>Known limits</a> · <a href={REPO}>GitHub</a>
        </p>
      </>
    ),
  },
];

export default function Docs() {
  const [active, setActive] = useState(SECTIONS[0]!.id);
  useEffect(() => {
    const io = new IntersectionObserver(
      (es) => {
        const v = es
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (v) setActive(v.target.id);
      },
      { rootMargin: '-80px 0px -60% 0px' },
    );
    for (const s of SECTIONS) {
      const el = document.getElementById(s.id);
      if (el) io.observe(el);
    }
    return () => io.disconnect();
  }, []);
  const groups = [...new Set(SECTIONS.map((s) => s.group))];
  return (
    <div className="grid gap-10 lg:grid-cols-[200px_minmax(0,1fr)]">
      <aside className="hidden lg:block">
        <nav aria-label="Documentation" className="sticky top-20 flex flex-col gap-5">
          {groups.map((g) => (
            <div key={g}>
              <div className="mb-2 font-mono text-xs uppercase tracking-wide text-muted">{g}</div>
              <ul className="flex flex-col gap-0.5 border-l border-border">
                {SECTIONS.filter((s) => s.group === g).map((s) => (
                  <li key={s.id}>
                    <a
                      href={`#${s.id}`}
                      className={`-ml-px block border-l py-1 pl-3 text-sm no-underline hover:no-underline ${active === s.id ? 'border-text text-text' : 'border-transparent text-muted hover:text-text'}`}
                    >
                      {s.title}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </aside>
      <article className="max-w-3xl pb-24">
        <div className="mb-10">
          <div className="mb-3 font-mono text-xs text-muted">Documentation</div>
          <h1 className="text-5xl font-normal leading-tight">Build with ChainPe</h1>
          <p className="mt-4 text-lg text-muted">
            Sell an API, let an agent pay for it, and keep the owner in control.
          </p>
        </div>
        {SECTIONS.map((s) => (
          <section
            key={s.id}
            id={s.id}
            className="scroll-mt-24 border-t border-border py-10 leading-relaxed [&_a]:text-text [&_a]:underline [&_a]:decoration-border-strong [&_a]:underline-offset-4 [&_p]:my-3"
          >
            <div className="mb-1 font-mono text-xs text-muted">{s.group}</div>
            <h2 className="mb-4 font-serif text-3xl">{s.title}</h2>
            {s.body}
          </section>
        ))}
      </article>
    </div>
  );
}
