CREATE TABLE "escrow_address_intents" (
	"entry_id" text PRIMARY KEY NOT NULL,
	"ref" text NOT NULL,
	"address" text NOT NULL,
	"terms" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "escrow_address_intents_open" ON "escrow_address_intents" USING btree ("settled_at","checked_at");