CREATE TABLE "escrow_deposits" (
	"tx_hash" text PRIMARY KEY NOT NULL,
	"ref" text NOT NULL,
	"entry_id" text NOT NULL,
	"seller" text NOT NULL,
	"payer" text NOT NULL,
	"token" text NOT NULL,
	"amount" text NOT NULL,
	"terms" jsonb NOT NULL,
	"status" text NOT NULL,
	"held" text NOT NULL,
	"deliver_by" bigint NOT NULL,
	"refund_until" bigint NOT NULL,
	"height" bigint NOT NULL,
	"time" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "escrow_deposits_entry_id_unique" UNIQUE("entry_id")
);
--> statement-breakpoint
CREATE INDEX "escrow_deposits_ref" ON "escrow_deposits" USING btree ("ref");--> statement-breakpoint
CREATE INDEX "escrow_deposits_status" ON "escrow_deposits" USING btree ("status","deliver_by");