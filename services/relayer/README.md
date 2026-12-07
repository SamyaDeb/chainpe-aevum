# services/relayer

Submits user-signed intents (pays tQDAY gas only), nonce manager, keepers for escrow deadlines. Covers: settle/fund and `PaymentPolicy.pay` with pre-flight (previewPay + eth_call), session-signed consumer actions (`consumer_actions`), keeper (escrow exits + `claimRefund`).
