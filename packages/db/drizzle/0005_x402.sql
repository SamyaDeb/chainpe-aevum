CREATE TABLE "x402_settlements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"asset" "evm_address" NOT NULL,
	"from_address" "evm_address" NOT NULL,
	"nonce" "bytes32" NOT NULL,
	"service_id" "bytes32" NOT NULL,
	"pay_to" "evm_address" NOT NULL,
	"value_atomic" numeric(78, 0) NOT NULL,
	"valid_after" numeric(78, 0) NOT NULL,
	"valid_before" numeric(78, 0) NOT NULL,
	"signature" text NOT NULL,
	"status" text DEFAULT 'signed' NOT NULL,
	"tx_hash" text,
	"tx_nonce" bigint,
	"tx_sent_at" timestamp with time zone,
	"tx_fees" jsonb,
	"submit_attempts" integer DEFAULT 0 NOT NULL,
	"block_number" bigint,
	"last_error_code" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "x402_settlements_value_pos" CHECK ("x402_settlements"."value_atomic" > 0),
	CONSTRAINT "x402_settlements_status" CHECK ("x402_settlements"."status" IN ('signed','submitted','included','confirmed','failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "x402_settlements_authorization_uq" ON "x402_settlements" USING btree ("chain_id","asset","from_address","nonce");--> statement-breakpoint
CREATE INDEX "x402_settlements_status_idx" ON "x402_settlements" USING btree ("status","created_at");