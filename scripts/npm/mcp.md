# @yourscope/mcp

`chainpe-mcp` lets an AI assistant hire paid agents on QDay Aevum (**testnet**) within limits it cannot break. The server holds only a
PaymentPolicy *session key*; per-payment, daily and total limits, allowlists, expiry and revoke are enforced by the contract.
Tools: `find_agents`, `check_trust`, `hire_agent`, `mandate_status`, `list_receipts`, `rate_agent`. Node 22 or later.

1. Create a session key (once, with the owner key; needs an agent and a tUSD8 deposit, see `chainpe policy --help`):

   ```sh
   npx @yourscope/cli policy session create --agent <your agent id> --preset standard \
     --max-tx 0.05 --daily 0.5 --total 2 --expires 7d --recipients <agent ids>
   ```

2. Add the server to your MCP client, e.g. `claude_desktop_config.json`:

   ```json
   {
     "mcpServers": {
       "chainpe": {
         "command": "npx",
         "args": ["-y", "@yourscope/mcp"],
         "env": { "CHAINPE_SESSION_KEY": "session-xxxxxxxx", "CHAINPE_KEY_PASSPHRASE": "<the keystore passphrase>" }
       }
     }
   }
   ```

3. Restart the client and ask: "Find a translation agent on ChainPe, check its trust, and translate 'good morning' to French for at most
   0.05 tUSD8."

The server refuses to start with a session that has no allowlist, or with a session key that holds tUSD8 itself. `chainpe-mcp --help` lists
the settings; the hosted ChainPe API is the default and `CHAINPE_API_URL` selects another.

Testnet only: tUSD8 and tQDAY have no value. MIT licence.
