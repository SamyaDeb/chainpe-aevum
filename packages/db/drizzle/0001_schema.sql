CREATE TYPE "public"."dispute_status" AS ENUM('open', 'resolved', 'resolved_timeout');--> statement-breakpoint
CREATE TYPE "public"."escrow_status" AS ENUM('funded', 'submitted', 'released', 'refunded', 'disputed', 'resolved');--> statement-breakpoint
CREATE TYPE "public"."finality" AS ENUM('included', 'confirmed', 'verified');--> statement-breakpoint
CREATE TYPE "public"."flag_severity" AS ENUM('info', 'medium', 'high', 'critical');--> statement-breakpoint
CREATE TYPE "public"."intent_status" AS ENUM('created', 'awaiting_approval', 'signed', 'submitted', 'included', 'confirmed', 'failed', 'expired', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."job_status" AS ENUM('queued', 'running', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "public"."payment_mode" AS ENUM('direct', 'escrow');--> statement-breakpoint
CREATE TYPE "public"."receipt_status" AS ENUM('settled', 'partially_refunded', 'refunded');--> statement-breakpoint
CREATE TYPE "public"."request_status" AS ENUM('quoted', 'paying', 'funded', 'paid', 'in_progress', 'submitted', 'delivered', 'confirmed', 'released', 'refunded', 'disputed', 'resolved', 'expired');--> statement-breakpoint
CREATE TYPE "public"."verification_status" AS ENUM('unverified', 'verified', 'mismatch');--> statement-breakpoint
CREATE TABLE "agent_clusters" (
	"chain_id" integer NOT NULL,
	"run_id" uuid NOT NULL,
	"cluster_id" text NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"signals" jsonb,
	CONSTRAINT "agent_clusters_chain_id_run_id_agent_id_pk" PRIMARY KEY("chain_id","run_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "agent_counterparties" (
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"counterparty_agent_id" numeric(78, 0) NOT NULL,
	"role" text NOT NULL,
	"jobs_total" integer DEFAULT 0 NOT NULL,
	"jobs_success" integer DEFAULT 0 NOT NULL,
	"jobs_failed" integer DEFAULT 0 NOT NULL,
	"amount_total_atomic" numeric(78, 0) DEFAULT 0 NOT NULL,
	"first_at" timestamp with time zone,
	"last_at" timestamp with time zone,
	"same_cluster" boolean DEFAULT false NOT NULL,
	"feedback_given_avg" numeric(6, 3),
	CONSTRAINT "agent_counterparties_chain_id_agent_id_counterparty_agent_id_role_pk" PRIMARY KEY("chain_id","agent_id","counterparty_agent_id","role"),
	CONSTRAINT "agent_counterparties_role" CHECK ("agent_counterparties"."role" IN ('provider','consumer'))
);
--> statement-breakpoint
CREATE TABLE "agent_identities" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"kind" text NOT NULL,
	"key" text,
	"value" "bytea",
	"actor" "evm_address",
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "agent_identities_kind" CHECK ("agent_identities"."kind" IN ('registered','uri_updated','metadata_set','wallet_set','wallet_unset','transferred'))
);
--> statement-breakpoint
CREATE TABLE "agent_services" (
	"chain_id" integer NOT NULL,
	"service_id" "bytes32" NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"name" text NOT NULL,
	"category_hash" "bytes32" NOT NULL,
	"category_slug" text,
	"pay_to" "evm_address" NOT NULL,
	"token" "evm_address" NOT NULL,
	"price_atomic" numeric(78, 0) NOT NULL,
	"modes" smallint NOT NULL,
	"required_validator" "evm_address",
	"min_validation_score" smallint DEFAULT 0 NOT NULL,
	"completion_window_s" integer NOT NULL,
	"review_window_s" integer NOT NULL,
	"endpoint" text NOT NULL,
	"metadata_uri" text,
	"metadata_hash" "bytes32",
	"metadata" jsonb,
	"metadata_valid" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"availability_24h" numeric(5, 4),
	"published_block" bigint NOT NULL,
	"updated_block" bigint NOT NULL,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"search" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, coalesce(name, '') || ' ' || coalesce(category_slug, '') || ' ' || coalesce(metadata->>'title', '') || ' ' || coalesce(metadata->>'description', '') || ' ' || coalesce(metadata->>'category', ''))) STORED,
	CONSTRAINT "agent_services_chain_id_service_id_pk" PRIMARY KEY("chain_id","service_id"),
	CONSTRAINT "agent_services_price_pos" CHECK ("agent_services"."price_atomic" > 0),
	CONSTRAINT "agent_services_modes" CHECK ("agent_services"."modes" BETWEEN 1 AND 3)
);
--> statement-breakpoint
CREATE TABLE "agent_wallets" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"address" "evm_address" NOT NULL,
	"role" text NOT NULL,
	"first_seen_block" bigint,
	"first_funder" "evm_address",
	"first_funded_at" timestamp with time zone,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "agent_wallets_role" CHECK ("agent_wallets"."role" IN ('owner','agent_wallet','session_key','payer'))
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"identity_registry" "evm_address" NOT NULL,
	"global_id" text,
	"owner" "evm_address" NOT NULL,
	"agent_wallet" "evm_address",
	"agent_uri" text,
	"name" text,
	"description" text,
	"image_url" text,
	"capabilities" text[] DEFAULT '{}'::text[] NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"domain_verified" boolean DEFAULT false NOT NULL,
	"card_valid" boolean DEFAULT false NOT NULL,
	"registered_block" bigint NOT NULL,
	"registered_at" timestamp with time zone NOT NULL,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"user_id" uuid,
	"display_name" text,
	"tags" text[],
	"search" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, coalesce(name, '') || ' ' || coalesce(description, '') || ' ' || chainpe_join(capabilities))) STORED,
	CONSTRAINT "agents_chain_id_agent_id_pk" PRIMARY KEY("chain_id","agent_id"),
	CONSTRAINT "agents_global_id_unique" UNIQUE("global_id")
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text,
	"agent_id" numeric(78, 0),
	"prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "api_keys_key_hash_unique" UNIQUE("key_hash"),
	CONSTRAINT "api_keys_prefix_len" CHECK (char_length("api_keys"."prefix") = 8),
	CONSTRAINT "api_keys_scopes_known" CHECK ("api_keys"."scopes" <@ ARRAY['read','intents:write','evidence:write','services:write']::text[])
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"subject" text,
	"details" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "block_headers" (
	"chain_id" integer NOT NULL,
	"number" bigint NOT NULL,
	"hash" text NOT NULL,
	"parent_hash" text NOT NULL,
	"time" timestamp with time zone NOT NULL,
	CONSTRAINT "block_headers_chain_id_number_pk" PRIMARY KEY("chain_id","number")
);
--> statement-breakpoint
CREATE TABLE "disputes" (
	"chain_id" integer NOT NULL,
	"payment_id" "bytes32" NOT NULL,
	"request_id" "bytes32" NOT NULL,
	"opener" "evm_address" NOT NULL,
	"reason_hash" "bytes32",
	"reason_uri" text,
	"status" "dispute_status" NOT NULL,
	"dispute_deadline" timestamp with time zone,
	"payer_share_bps" integer,
	"ruling_hash" "bytes32",
	"resolved_by" "evm_address",
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"opened_block" bigint NOT NULL,
	"resolved_block" bigint,
	CONSTRAINT "disputes_chain_id_payment_id_pk" PRIMARY KEY("chain_id","payment_id")
);
--> statement-breakpoint
CREATE TABLE "evidence_objects" (
	"hash" "bytes32" PRIMARY KEY NOT NULL,
	"media_type" text NOT NULL,
	"size" integer NOT NULL,
	"body" "bytea" NOT NULL,
	"uploader" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evidence_objects_size" CHECK ("evidence_objects"."size" <= 262144)
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"key" text NOT NULL,
	"scope" text NOT NULL,
	"body_hash" text NOT NULL,
	"status" integer NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_scope_key_pk" PRIMARY KEY("scope","key")
);
--> statement-breakpoint
CREATE TABLE "indexed_events" (
	"chain_id" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"address" "evm_address" NOT NULL,
	"stream" text NOT NULL,
	"event_name" text NOT NULL,
	"args" jsonb NOT NULL,
	"entity_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "indexed_events_chain_id_tx_hash_log_index_pk" PRIMARY KEY("chain_id","tx_hash","log_index")
);
--> statement-breakpoint
CREATE TABLE "indexer_cursors" (
	"chain_id" integer NOT NULL,
	"stream" text NOT NULL,
	"last_block" bigint NOT NULL,
	"last_block_hash" text,
	"halted_reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "indexer_cursors_chain_id_stream_pk" PRIMARY KEY("chain_id","stream")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"queue" text NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "job_status" DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"intent_hash" "bytes32" NOT NULL,
	"request_id" "bytes32" NOT NULL,
	"target" "evm_address" NOT NULL,
	"via_policy" boolean DEFAULT false NOT NULL,
	"session_key" "evm_address",
	"intent" jsonb NOT NULL,
	"amount_atomic" numeric(78, 0) NOT NULL,
	"status" "intent_status" DEFAULT 'created' NOT NULL,
	"token_signature" text,
	"session_signature" text,
	"owner_signature" text,
	"idempotency_key" text,
	"submit_attempts" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"last_error" text,
	"tx_hash" text,
	"tx_nonce" bigint,
	"tx_sent_at" timestamp with time zone,
	"tx_fees" jsonb,
	"valid_before" timestamp with time zone NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_intents_intent_hash_unique" UNIQUE("intent_hash"),
	CONSTRAINT "payment_intents_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "payment_receipts" (
	"chain_id" integer NOT NULL,
	"payment_id" "bytes32" NOT NULL,
	"tx_hash" text NOT NULL,
	"block_number" bigint NOT NULL,
	"block_time" timestamp with time zone,
	"gas_used" bigint,
	"effective_gas_price" numeric(78, 0),
	"explorer_url" text,
	"confirmations" integer DEFAULT 0 NOT NULL,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"verified_batch" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_receipts_chain_id_payment_id_pk" PRIMARY KEY("chain_id","payment_id")
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"chain_id" integer NOT NULL,
	"payment_id" "bytes32" NOT NULL,
	"request_id" "bytes32" NOT NULL,
	"service_id" "bytes32" NOT NULL,
	"mode" "payment_mode" NOT NULL,
	"payer" "evm_address" NOT NULL,
	"payer_agent_id" numeric(78, 0) NOT NULL,
	"payee_agent_id" numeric(78, 0) NOT NULL,
	"pay_to" "evm_address" NOT NULL,
	"token" "evm_address" NOT NULL,
	"amount_atomic" numeric(78, 0) NOT NULL,
	"refunded_atomic" numeric(78, 0) DEFAULT 0 NOT NULL,
	"relayer" "evm_address",
	"session_key" "evm_address",
	"escrow_status" "escrow_status",
	"receipt_status" "receipt_status",
	"verification" "verification_status" DEFAULT 'unverified' NOT NULL,
	"contract" "evm_address" NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "payments_chain_id_payment_id_pk" PRIMARY KEY("chain_id","payment_id"),
	CONSTRAINT "payments_request_id_unique" UNIQUE("request_id"),
	CONSTRAINT "payments_refund_le_amount" CHECK ("payments"."refunded_atomic" <= "payments"."amount_atomic")
);
--> statement-breakpoint
CREATE TABLE "policy_allowlists" (
	"chain_id" integer NOT NULL,
	"session_key" "evm_address" NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"allowed" boolean NOT NULL,
	CONSTRAINT "policy_allowlists_chain_id_session_key_kind_value_pk" PRIMARY KEY("chain_id","session_key","kind","value"),
	CONSTRAINT "policy_allowlists_kind" CHECK ("policy_allowlists"."kind" IN ('recipient','category'))
);
--> statement-breakpoint
CREATE TABLE "policy_balances" (
	"chain_id" integer NOT NULL,
	"owner" "evm_address" NOT NULL,
	"balance_atomic" numeric(78, 0) DEFAULT 0 NOT NULL,
	CONSTRAINT "policy_balances_chain_id_owner_pk" PRIMARY KEY("chain_id","owner")
);
--> statement-breakpoint
CREATE TABLE "relayer_nonces" (
	"chain_id" integer NOT NULL,
	"address" "evm_address" NOT NULL,
	"next_nonce" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relayer_nonces_chain_id_address_pk" PRIMARY KEY("chain_id","address")
);
--> statement-breakpoint
CREATE TABLE "relayer_state" (
	"chain_id" integer NOT NULL,
	"address" "evm_address" NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"pause_reason" text,
	"gas_balance" numeric(78, 0),
	"queue_depth" integer DEFAULT 0 NOT NULL,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relayer_state_chain_id_address_pk" PRIMARY KEY("chain_id","address")
);
--> statement-breakpoint
CREATE TABLE "reputation_feedback" (
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"client" "evm_address" NOT NULL,
	"feedback_index" bigint NOT NULL,
	"value" numeric(78, 0) NOT NULL,
	"value_decimals" smallint NOT NULL,
	"tag1" text,
	"tag2" text,
	"endpoint" text,
	"feedback_uri" text,
	"feedback_hash" "bytes32",
	"request_id" "bytes32",
	"file_ok" boolean,
	"file_json" jsonb,
	"revoked" boolean DEFAULT false NOT NULL,
	"counted" boolean DEFAULT false NOT NULL,
	"rejection_reason" text,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "reputation_feedback_chain_id_agent_id_client_feedback_index_pk" PRIMARY KEY("chain_id","agent_id","client","feedback_index")
);
--> statement-breakpoint
CREATE TABLE "reputation_responses" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"client" "evm_address" NOT NULL,
	"feedback_index" bigint NOT NULL,
	"responder" "evm_address" NOT NULL,
	"response_uri" text,
	"response_hash" "bytes32",
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "service_probes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"service_id" "bytes32" NOT NULL,
	"probed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ok" boolean NOT NULL,
	"http_status" integer,
	"latency_ms" integer,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "service_requests" (
	"chain_id" integer NOT NULL,
	"request_id" "bytes32" NOT NULL,
	"payment_id" "bytes32",
	"service_id" "bytes32" NOT NULL,
	"provider_agent_id" numeric(78, 0) NOT NULL,
	"consumer_agent_id" numeric(78, 0),
	"payer" "evm_address",
	"mode" "payment_mode",
	"status" "request_status" NOT NULL,
	"amount_atomic" numeric(78, 0),
	"input_hash" "bytes32",
	"evidence_hash" "bytes32",
	"validation_request_hash" "bytes32",
	"evidence_uri" text,
	"completion_deadline" timestamp with time zone,
	"review_deadline" timestamp with time zone,
	"dispute_deadline" timestamp with time zone,
	"outcome" text,
	"payer_share_bps" integer,
	"feedback_eligible" boolean DEFAULT false NOT NULL,
	"evidence_level" smallint,
	"terminal_at" timestamp with time zone,
	"last_actor" "evm_address",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_requests_chain_id_request_id_pk" PRIMARY KEY("chain_id","request_id"),
	CONSTRAINT "service_requests_payment_id_unique" UNIQUE("payment_id"),
	CONSTRAINT "service_requests_amount_pos" CHECK ("service_requests"."amount_atomic" IS NULL OR "service_requests"."amount_atomic" > 0),
	CONSTRAINT "service_requests_outcome" CHECK ("service_requests"."outcome" IS NULL OR "service_requests"."outcome" IN ('confirmed','validated','review_timeout','satisfied','unsatisfied','provider_cancel','completion_timeout','dispute_resolved','refunded'))
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"user_agent" text
);
--> statement-breakpoint
CREATE TABLE "siwe_nonces" (
	"nonce" text PRIMARY KEY NOT NULL,
	"address" "evm_address" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "spending_policies" (
	"chain_id" integer NOT NULL,
	"session_key" "evm_address" NOT NULL,
	"owner" "evm_address" NOT NULL,
	"agent_id" numeric(78, 0),
	"config" jsonb NOT NULL,
	"spent_total_atomic" numeric(78, 0) DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"frozen" boolean DEFAULT false NOT NULL,
	"label" text,
	"created_block" bigint NOT NULL,
	"updated_block" bigint NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "spending_policies_chain_id_session_key_pk" PRIMARY KEY("chain_id","session_key")
);
--> statement-breakpoint
CREATE TABLE "tokens" (
	"chain_id" integer NOT NULL,
	"address" "evm_address" NOT NULL,
	"symbol" text NOT NULL,
	"decimals" smallint NOT NULL,
	"eip712_name" text,
	"eip712_version" text,
	CONSTRAINT "tokens_chain_id_address_pk" PRIMARY KEY("chain_id","address"),
	CONSTRAINT "tokens_decimals_range" CHECK ("tokens"."decimals" BETWEEN 0 AND 36)
);
--> statement-breakpoint
CREATE TABLE "trust_overrides" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"code" text NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trust_risk_flags" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"code" text NOT NULL,
	"severity" "flag_severity" NOT NULL,
	"related_agent_ids" numeric(78, 0)[],
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "trust_runs" (
	"run_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"model_version" integer NOT NULL,
	"input_block" bigint NOT NULL,
	"stats" jsonb
);
--> statement-breakpoint
CREATE TABLE "trust_score_history" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"model_version" integer NOT NULL,
	"score" smallint NOT NULL,
	"confidence" smallint NOT NULL,
	"components" jsonb NOT NULL,
	"risk_flags_mask" integer DEFAULT 0 NOT NULL,
	"top_factors" jsonb,
	"evidence_root" "bytes32",
	"input_block" bigint NOT NULL,
	"computed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trust_scores" (
	"chain_id" integer NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"model_version" integer NOT NULL,
	"score" smallint NOT NULL,
	"confidence" smallint NOT NULL,
	"components" jsonb NOT NULL,
	"risk_flags_mask" integer DEFAULT 0 NOT NULL,
	"evidence_root" "bytes32",
	"input_block" bigint NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"committed_tx" text,
	"committed_at" timestamp with time zone,
	CONSTRAINT "trust_scores_chain_id_agent_id_model_version_pk" PRIMARY KEY("chain_id","agent_id","model_version"),
	CONSTRAINT "trust_scores_range" CHECK ("trust_scores"."score" BETWEEN 0 AND 100 AND "trust_scores"."confidence" BETWEEN 0 AND 100)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"address" "evm_address" NOT NULL,
	"display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone,
	CONSTRAINT "users_address_unique" UNIQUE("address"),
	CONSTRAINT "users_display_name_len" CHECK (char_length("users"."display_name") <= 64)
);
--> statement-breakpoint
CREATE TABLE "validation_records" (
	"chain_id" integer NOT NULL,
	"request_hash" "bytes32" NOT NULL,
	"agent_id" numeric(78, 0) NOT NULL,
	"validator" "evm_address" NOT NULL,
	"request_uri" text,
	"payment_id" "bytes32",
	"response" smallint,
	"response_uri" text,
	"response_hash" "bytes32",
	"tag" text,
	"requested_at" timestamp with time zone,
	"responded_at" timestamp with time zone,
	"validator_weight" numeric(4, 3),
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_time" timestamp with time zone,
	"finality" "finality" DEFAULT 'included' NOT NULL,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "validation_records_chain_id_request_hash_pk" PRIMARY KEY("chain_id","request_hash"),
	CONSTRAINT "validation_records_response_range" CHECK ("validation_records"."response" IS NULL OR "validation_records"."response" BETWEEN 0 AND 100)
);
--> statement-breakpoint
ALTER TABLE "agent_clusters" ADD CONSTRAINT "agent_clusters_run_id_trust_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."trust_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_identities_event_uq" ON "agent_identities" USING btree ("chain_id","tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "agent_identities_agent_idx" ON "agent_identities" USING btree ("agent_id","block_number");--> statement-breakpoint
CREATE INDEX "agent_services_agent_idx" ON "agent_services" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "agent_services_category_idx" ON "agent_services" USING btree ("category_hash","active");--> statement-breakpoint
CREATE INDEX "agent_services_price_idx" ON "agent_services" USING btree ("price_atomic");--> statement-breakpoint
CREATE INDEX "agent_services_search_idx" ON "agent_services" USING gin ("search");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_wallets_uq" ON "agent_wallets" USING btree ("chain_id","agent_id","address","role");--> statement-breakpoint
CREATE INDEX "agent_wallets_address_idx" ON "agent_wallets" USING btree ("address");--> statement-breakpoint
CREATE INDEX "agent_wallets_funder_idx" ON "agent_wallets" USING btree ("first_funder");--> statement-breakpoint
CREATE INDEX "agents_owner_idx" ON "agents" USING btree ("owner");--> statement-breakpoint
CREATE INDEX "agents_wallet_idx" ON "agents" USING btree ("agent_wallet");--> statement-breakpoint
CREATE INDEX "agents_search_idx" ON "agents" USING gin ("search");--> statement-breakpoint
CREATE INDEX "agents_registered_at_idx" ON "agents" USING btree ("registered_at");--> statement-breakpoint
CREATE INDEX "api_keys_user_idx" ON "api_keys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idempotency_created_idx" ON "idempotency_keys" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "indexed_events_block_idx" ON "indexed_events" USING btree ("chain_id","block_number");--> statement-breakpoint
CREATE INDEX "indexed_events_name_idx" ON "indexed_events" USING btree ("event_name","block_number");--> statement-breakpoint
CREATE INDEX "indexed_events_entity_idx" ON "indexed_events" USING gin ("entity_keys");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_queue_key_uq" ON "jobs" USING btree ("queue","key");--> statement-breakpoint
CREATE INDEX "jobs_ready_idx" ON "jobs" USING btree ("queue","run_at") WHERE "jobs"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "payment_intents_status_idx" ON "payment_intents" USING btree ("status","valid_before");--> statement-breakpoint
CREATE INDEX "payment_intents_request_idx" ON "payment_intents" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_intents_one_live_per_request" ON "payment_intents" USING btree ("request_id") WHERE "payment_intents"."status" NOT IN ('failed','expired','cancelled');--> statement-breakpoint
CREATE INDEX "payments_payer_agent_idx" ON "payments" USING btree ("payer_agent_id","block_time");--> statement-breakpoint
CREATE INDEX "payments_payee_agent_idx" ON "payments" USING btree ("payee_agent_id","block_time");--> statement-breakpoint
CREATE INDEX "payments_payer_idx" ON "payments" USING btree ("payer");--> statement-breakpoint
CREATE INDEX "reputation_feedback_agent_idx" ON "reputation_feedback" USING btree ("agent_id","counted");--> statement-breakpoint
CREATE INDEX "reputation_feedback_request_idx" ON "reputation_feedback" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "reputation_feedback_client_idx" ON "reputation_feedback" USING btree ("client");--> statement-breakpoint
CREATE UNIQUE INDEX "reputation_responses_event_uq" ON "reputation_responses" USING btree ("chain_id","tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "service_probes_service_idx" ON "service_probes" USING btree ("service_id","probed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "service_requests_provider_idx" ON "service_requests" USING btree ("provider_agent_id","terminal_at");--> statement-breakpoint
CREATE INDEX "service_requests_consumer_idx" ON "service_requests" USING btree ("consumer_agent_id","terminal_at");--> statement-breakpoint
CREATE INDEX "service_requests_status_idx" ON "service_requests" USING btree ("status");--> statement-breakpoint
CREATE INDEX "service_requests_review_idx" ON "service_requests" USING btree ("review_deadline") WHERE "service_requests"."status" = 'submitted';--> statement-breakpoint
CREATE INDEX "service_requests_completion_idx" ON "service_requests" USING btree ("completion_deadline") WHERE "service_requests"."status" = 'funded';--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "siwe_nonces_expires_idx" ON "siwe_nonces" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "trust_risk_flags_uq" ON "trust_risk_flags" USING btree ("chain_id","agent_id","code",("evidence"->>'key'));--> statement-breakpoint
CREATE INDEX "trust_risk_flags_agent_idx" ON "trust_risk_flags" USING btree ("agent_id","active");--> statement-breakpoint
CREATE INDEX "trust_score_history_agent_idx" ON "trust_score_history" USING btree ("agent_id","computed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "trust_scores_score_idx" ON "trust_scores" USING btree ("score" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "validation_records_agent_idx" ON "validation_records" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "validation_records_validator_idx" ON "validation_records" USING btree ("validator");--> statement-breakpoint
CREATE INDEX "validation_records_payment_idx" ON "validation_records" USING btree ("payment_id");