-- T-210: a requestId is unique per (payer, payerAgentId) on chain (ChainPeTypes.requestKey), not globally.
-- Hand-ordered (drizzle-kit emitted the PK before the column it needs) and with a backfill; the snapshot is drizzle-kit's.
ALTER TABLE "payments" DROP CONSTRAINT "payments_request_id_unique";--> statement-breakpoint
ALTER TABLE "service_requests" ADD COLUMN "payer_agent_id" numeric(78, 0);--> statement-breakpoint
-- backfill from the bound payment (exact payerAgentId, 0 included), else the quote's consumer agent (NULL there means 0)
UPDATE "service_requests" r SET "payer_agent_id" = coalesce(
    (SELECT p."payer_agent_id" FROM "payments" p WHERE p."chain_id" = r."chain_id" AND p."payment_id" = r."payment_id"),
    r."consumer_agent_id", 0),
  "payer" = coalesce(r."payer",
    (SELECT p."payer" FROM "payments" p WHERE p."chain_id" = r."chain_id" AND p."payment_id" = r."payment_id"));--> statement-breakpoint
ALTER TABLE "service_requests" ALTER COLUMN "payer_agent_id" SET NOT NULL;--> statement-breakpoint
-- fails loudly if a row has neither a payer nor a bound payment (none are written that way since T-031)
ALTER TABLE "service_requests" ALTER COLUMN "payer" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "service_requests" DROP CONSTRAINT "service_requests_chain_id_request_id_pk";--> statement-breakpoint
ALTER TABLE "service_requests" ADD CONSTRAINT "service_requests_chain_id_request_id_payer_payer_agent_id_pk" PRIMARY KEY("chain_id","request_id","payer","payer_agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_request_key" ON "payments" USING btree ("chain_id","contract","payer","payer_agent_id","request_id");--> statement-breakpoint
CREATE INDEX "payments_request_idx" ON "payments" USING btree ("chain_id","request_id");
