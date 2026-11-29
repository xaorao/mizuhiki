DROP INDEX "relay_log_account_idx";--> statement-breakpoint
ALTER TABLE "relay_log" ADD COLUMN "class" text DEFAULT 'signed' NOT NULL;--> statement-breakpoint
CREATE INDEX "relay_log_account_idx" ON "relay_log" USING btree ("account","class","created_at");