-- Hand-written first migration (DATABASE_SCHEMA.md §0): extension, domains and the immutable helper used by generated columns.
-- drizzle-kit does not model domains; every later migration is generated from src/schema.ts.
CREATE EXTENSION IF NOT EXISTS citext;--> statement-breakpoint
-- lower-case 0x + 40 hex; citext keeps comparisons case-insensitive, the CHECK keeps stored values lower-case
CREATE DOMAIN evm_address AS citext CHECK (VALUE::text ~ '^0x[0-9a-f]{40}$');--> statement-breakpoint
CREATE DOMAIN bytes32 AS text CHECK (VALUE ~ '^0x[0-9a-f]{64}$');--> statement-breakpoint
-- array_to_string is only STABLE; generated tsvector columns need an IMMUTABLE expression (text[] output never depends on settings)
CREATE FUNCTION chainpe_join(text[]) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT coalesce(array_to_string($1, ' '), '') $$;
