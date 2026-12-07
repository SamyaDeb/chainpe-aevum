CREATE TABLE "funding_transfers" (
	"chain_id" integer NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"from_address" "evm_address" NOT NULL,
	"to_address" "evm_address" NOT NULL,
	"token" text NOT NULL,
	"value_atomic" numeric(78, 0) NOT NULL,
	"block_number" bigint NOT NULL,
	"block_time" timestamp with time zone,
	"source" text NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "funding_transfers_chain_id_tx_hash_log_index_pk" PRIMARY KEY("chain_id","tx_hash","log_index"),
	CONSTRAINT "funding_transfers_token" CHECK ("funding_transfers"."token" IN ('native','tusd8')),
	CONSTRAINT "funding_transfers_source" CHECK ("funding_transfers"."source" IN ('log','blockscout'))
);
--> statement-breakpoint
CREATE TABLE "trust_commit_queue" (
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"reason" text NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	CONSTRAINT "trust_commit_queue_chain_id_agent_id_pk" PRIMARY KEY("chain_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "trust_commitments" (
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"model_version" integer NOT NULL,
	"score" smallint NOT NULL,
	"confidence" smallint NOT NULL,
	"risk_flags_mask" integer NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"evidence_root" "bytes32" NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "trust_commitments_chain_id_agent_id_pk" PRIMARY KEY("chain_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "trust_models" (
	"chain_id" integer NOT NULL,
	"model_version" integer NOT NULL,
	"spec_hash" "bytes32" NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "trust_models_chain_id_model_version_pk" PRIMARY KEY("chain_id","model_version")
);
--> statement-breakpoint
CREATE INDEX "funding_transfers_to_idx" ON "funding_transfers" USING btree ("to_address","block_number");