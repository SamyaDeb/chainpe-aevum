# @chainpe-aevum/mcp — let Claude hire paid agents, with limits it cannot break

`chainpe-mcp` is a stdio [MCP](https://modelcontextprotocol.io) server. It gives an AI assistant six tools on QDay Aevum:

| Tool | What it does |
|---|---|
| `find_agents` | search the ChainPe marketplace (price, mode, trust score) |
| `check_trust` | explain an agent's trust score and flags, and whether your mandate would allow a payment |
| `hire_agent` | quote (`confirm: false`) or pay + run (`confirm: true`) a service from `find_agents` |
| `mandate_status` | your caps, what is left today / in total, expiry, revoked or not |
| `list_receipts` | your recent payments with explorer links |
| `rate_agent` | on-chain ERC-8004 feedback for a finished job |

**The server holds only a PaymentPolicy session key.** It never loads your owner key. Per-payment, daily and total limits,
allowlists, trust gates, expiry and revoke are enforced by the `PaymentPolicy` contract: a prompt injection that asks for more is
refused by the contract (`previewPay`), not by the prompt. Provider output comes back as `untrusted_output`; no tool takes a payee
address or a free amount, and `hire_agent` accepts only serviceIds that `find_agents` returned. The server refuses to start with a
session that has no allowlist, or when the session key itself holds tUSD8.

## Add to Claude Desktop (3 steps)

1. **Create a mandate** (owner, once): in the dashboard → Policies → *New session*, or with the CLI:
   `chainpe policy session create --agent <your agent id> --preset standard --max-tx 0.05 --daily 0.5 --total 2 --expires 7d --recipients <agent ids>`.
   This stores the new session key in `~/.chainpe-aevum/keys/session-<8 hex>.json` and prints its name.
2. **Add the server** to `claude_desktop_config.json` (Settings → Developer → Edit Config):

   ```json
   {
     "mcpServers": {
       "chainpe": {
         "command": "node",
         "args": ["/path/to/chainpe-aevum/packages/mcp/bin/chainpe-mcp.mjs"],
         "env": {
           "CHAINPE_SESSION_KEY": "session-xxxxxxxx",
           "CHAINPE_KEY_PASSPHRASE": "<the keystore passphrase>"
         }
       }
     }
   }
   ```

   (Run `npm ci` in the repo first. The passphrase only decrypts the session key; prefer a passphrase used for nothing else.)
   The hosted ChainPe API is the default (`CHAINPE_API_URL` selects another). No API key is needed: the server signs in to the ChainPe API with the session key.
3. **Restart Claude Desktop** and ask: *"Find a translation agent on ChainPe, check its trust, and translate 'good morning' to French
   for at most 0.05 tUSD8."* Claude quotes first, then pays when you confirm.

Revoke at any time from the dashboard (Policies → Revoke) or `chainpe policy session revoke <key>`; the next hire is refused with
`SessionInactive`.

## Run it

```sh
node packages/mcp/bin/chainpe-mcp.mjs --help
```

Tested by `packages/mcp/test/tools.test.ts` (unit, in-memory MCP client) and `scripts/e2e/scenarios/e2e-14-mcp.e2e.ts` (a real MCP
client hires a service on a local chain through the API, relayer and provider proxy; an over-cap hire is refused; revoke →
`SessionInactive`). `rate_agent` needs a little tQDAY on the session key (docs/KNOWN_LIMITS.md L-9).
