CREATE TABLE "consumer_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"payment_id" "bytes32" NOT NULL,
	"request_id" "bytes32" NOT NULL,
	"kind" text NOT NULL,
	"session_key" "evm_address" NOT NULL,
	"deadline" numeric(78, 0) NOT NULL,
	"data" jsonb NOT NULL,
	"signature" text NOT NULL,
	"status" text DEFAULT 'signed' NOT NULL,
	"tx_hash" text,
	"tx_nonce" bigint,
	"submit_attempts" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"last_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consumer_actions_kind" CHECK ("consumer_actions"."kind" IN ('confirmEscrow','disputeEscrow','confirmDirect')),
	CONSTRAINT "consumer_actions_status" CHECK ("consumer_actions"."status" IN ('signed','submitted','included','failed'))
);
--> statement-breakpoint
ALTER TABLE "payment_intents" ADD COLUMN "spend_deadline" numeric(78, 0);--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "refund_credited_atomic" numeric(78, 0) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "policy_balances" ADD COLUMN "frozen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "policy_balances" ADD COLUMN "updated_block" bigint;--> statement-breakpoint
CREATE INDEX "consumer_actions_status_idx" ON "consumer_actions" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "consumer_actions_one_live" ON "consumer_actions" USING btree ("chain_id","payment_id","kind") WHERE "consumer_actions"."status" <> 'failed';