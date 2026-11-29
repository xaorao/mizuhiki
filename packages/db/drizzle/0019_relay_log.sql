CREATE TABLE "relay_log" (
	"id" text PRIMARY KEY NOT NULL,
	"account" text NOT NULL,
	"signer" text,
	"contract" text NOT NULL,
	"fn" text NOT NULL,
	"ip_hash" text NOT NULL,
	"status" text NOT NULL,
	"tx_hash" text,
	"gas_used" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "relay_log_account_idx" ON "relay_log" USING btree ("account","created_at");--> statement-breakpoint
CREATE INDEX "relay_log_ip_idx" ON "relay_log" USING btree ("ip_hash","created_at");--> statement-breakpoint
CREATE INDEX "relay_log_at_idx" ON "relay_log" USING btree ("created_at");