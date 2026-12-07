DROP INDEX "x402_settlements_status_idx";--> statement-breakpoint
ALTER TABLE "x402_settlements" ADD COLUMN "raw_tx" text;--> statement-breakpoint
CREATE INDEX "x402_settlements_payee_idx" ON "x402_settlements" USING btree ("pay_to","updated_at");--> statement-breakpoint
CREATE INDEX "x402_settlements_status_idx" ON "x402_settlements" USING btree ("status","updated_at");